package httpapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"regexp"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/sync/errgroup"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Grading happens here, never in the browser: readers who are not editing get
// answer-free questions (questions.LearnerView), and checking an answer or
// submitting an attempt sends the learner's answers by part id. Closed parts
// are scored by questions.ScorePart; open parts go to the grading slot's model,
// one request per answered part and one award per marking item, except on a
// shared page, where they stay Not marked. The response carries the key for what
// was just checked.

// answersMaxBytes bounds a request of answers: an open answer for each of up
// to 200 AI-marked parts (twice QuizOpenParts, as two editors' changes at
// once may merge past the cap, Epo 2026-11-22), 5,000 characters at up to
// four bytes each (4,000,000 bytes), plus the closed answers of the rest of a
// quiz of up to 300 parts.
const answersMaxBytes = 4 << 20

// checkMaxBytes bounds a quiz check, whose drawing answers come with their
// boards' pictures: together, one board's pictures at their most. The review
// and bank checks keep no drawing, so no pictures are sent to them.
const checkMaxBytes = answersMaxBytes + picturesMaxBody

var errGradeRequest = errors.New("answers must name parts of these questions, give every ordering part an order, and keep an open answer to text of at most 5,000 characters")

type openPart struct {
	question   string
	markscheme []string
	itemMarks  []float64
	answer     string
	// A canvas part: its marking image and type, in place of answer, the part
	// its drawing is stored under (questions.DrawingParts), which names the
	// image in a call, and its drawn sample answer's image, sent before it
	// when it has one.
	image     []byte
	imageType string
	drawing   string
	sample    sampleOwner
	// figures are the question's images in the order question numbers them
	// (questions.GradingTextAndFigures), read as sample's owner's.
	figures []map[string]any
}

// sampleOwner is a canvas part's drawn sample answer image (assetID) and what
// it and the question's images must belong to: the quiz checked (materialID)
// or the assignment's frozen copy (assignmentID). A bank question names
// neither: its figures are bank links, and it takes no drawn sample.
type sampleOwner struct {
	assetID, materialID, assignmentID string
}

// gradePlan is a grading request checked against the stored questions; open
// holds the answered open and canvas parts, the ones a model may grade, and
// drawings the boards (and images) a check sent, checked, which a signed-in
// check keeps.
type gradePlan struct {
	questions []map[string]any
	answers   map[string]any
	open      map[string]openPart
	drawings  map[string]checkedUpload
	// pictureTypes are each drawing's pictures' content types, as checked.
	pictureTypes map[string][]string
}

// planGrading refuses answers to parts the questions do not have, ordering
// parts with no order (the shown order is always an answer, so a client sends
// it), and open answers that are not text or are too long. Blank open answers
// earn 0 without a model call.
func planGrading(qs []map[string]any, answers map[string]any, owner sampleOwner) (gradePlan, error) {
	plan := gradePlan{questions: qs, answers: answers, open: map[string]openPart{}, drawings: map[string]checkedUpload{}, pictureTypes: map[string][]string{}}
	known := map[string]bool{}
	for _, q := range qs {
		// Parts answering in one canvas are answered by one drawing, sent
		// under the first of them (questions.DrawingParts).
		owners := questions.DrawingParts(q)
		parts, _ := q["parts"].([]any)
		for i, raw := range parts {
			p, _ := raw.(map[string]any)
			id, _ := p["id"].(string)
			known[id] = true
			a, _ := p["answer"].(map[string]any)
			if a["type"] == "coding" && answers[id] != nil && !questions.ValidCodingSubmission(answers[id]) {
				return gradePlan{}, errGradeRequest
			}
			if a["type"] == "ordering" && answers[id] == nil {
				return gradePlan{}, errGradeRequest
			}
			if lead := owners[id]; a["type"] == "canvas" && lead != id {
				// It takes none of its own (nor does a part missing its canvas,
				// which Validate refuses): it is marked on that drawing's image.
				if answers[id] != nil {
					return gradePlan{}, errGradeRequest
				}
				if drawn, ok := plan.open[lead]; ok && len(drawn.image) > 0 {
					items, marks := questions.MarkItems(p)
					text, figures := questions.GradingTextAndFigures(q, i)
					plan.open[id] = openPart{
						question: text, markscheme: items, itemMarks: marks, figures: figures,
						image: drawn.image, imageType: drawn.imageType, drawing: lead,
						sample: sampleOwner{assetID: questions.DrawnSampleImage(p), materialID: owner.materialID, assignmentID: owner.assignmentID},
					}
				}
				continue
			}
			if a["type"] == "canvas" && answers[id] != nil {
				drawing, imageType, pictureTypes, err := sentDrawing(answers[id])
				if err != nil {
					return gradePlan{}, err
				}
				plan.drawings[id] = drawing
				plan.pictureTypes[id] = pictureTypes
				// Stored as the drawing's id once kept (store.withDrawingAnswers).
				answers[id] = map[string]any{"drawing": ""}
				if imageType != "" {
					items, marks := questions.MarkItems(p)
					text, figures := questions.GradingTextAndFigures(q, i)
					plan.open[id] = openPart{
						question: text, markscheme: items, itemMarks: marks, figures: figures,
						image: drawing.Image, imageType: imageType, drawing: id,
						sample: sampleOwner{assetID: questions.DrawnSampleImage(p), materialID: owner.materialID, assignmentID: owner.assignmentID},
					}
				}
				continue
			}
			if a["type"] != "open" || answers[id] == nil {
				continue
			}
			text, ok := answers[id].(string)
			if !ok || utf8.RuneCountInString(text) > fieldlimits.QuizOpenAnswer {
				return gradePlan{}, errGradeRequest
			}
			if strings.TrimSpace(text) == "" {
				continue
			}
			items, marks := questions.MarkItems(p)
			question, figures := questions.GradingTextAndFigures(q, i)
			plan.open[id] = openPart{question: question, markscheme: items, itemMarks: marks, answer: text, figures: figures,
				sample: sampleOwner{materialID: owner.materialID, assignmentID: owner.assignmentID}}
		}
	}
	for id := range answers {
		if !known[id] {
			return gradePlan{}, errGradeRequest
		}
	}
	return plan, nil
}

// sentDrawing reads a canvas part's answer as a check sends it, {board,
// image, pictures}, the board as board JSON and the rest base64, and checks
// all of it before anything is stored or marked.
func sentDrawing(value any) (checkedUpload, string, []string, error) {
	m, ok := value.(map[string]any)
	if !ok {
		return checkedUpload{}, "", nil, errGradeRequest
	}
	decode := func(from map[string]any, key string) ([]byte, bool) {
		text, isText := from[key].(string)
		if !isText {
			return nil, from[key] == nil
		}
		b, err := base64.StdEncoding.DecodeString(text)
		return b, err == nil
	}
	// The answers arrived parsed; the board is written out again to be
	// checked and kept as the route's own boards are.
	sentBoard, isBoard := m["board"].(map[string]any)
	image, okImage := decode(m, "image")
	if !isBoard || !okImage {
		return checkedUpload{}, "", nil, errGradeRequest
	}
	board, err := json.Marshal(sentBoard)
	if err != nil {
		return checkedUpload{}, "", nil, errGradeRequest
	}
	upload := drawingUpload{Board: board, Image: image}
	if sent, given := m["pictures"]; given && sent != nil {
		list, isList := sent.([]any)
		if !isList || len(list) > fieldlimits.BoardPictures {
			return checkedUpload{}, "", nil, errGradeRequest
		}
		for _, raw := range list {
			picture, _ := raw.(map[string]any)
			id, _ := picture["sourceId"].(string)
			data, okData := decode(picture, "data")
			if !okData {
				return checkedUpload{}, "", nil, errGradeRequest
			}
			upload.Pictures = append(upload.Pictures, drawingPicture{SourceID: id, Data: data})
		}
	}
	checked, imageType, err := checkedDrawing(upload)
	if err != nil {
		return checkedUpload{}, "", nil, err
	}
	pictureTypes, err := checkedPictures(upload.Pictures)
	return checked, imageType, pictureTypes, err
}

// gradeRequestError answers a refused plan with 422 and passes others on.
func gradeRequestError(err error) error {
	if errors.Is(err, errGradeRequest) {
		return huma.Error422UnprocessableEntity(err.Error())
	}
	return hErr(err)
}

// checkPlanPictures holds each drawn answer in plan to the board's picture
// count and byte budget, the pictures of the question's quiz quizID ("" for
// none) included, so every grading path refuses the same answer.
func (a *api) checkPlanPictures(ctx context.Context, quizID string, plan gradePlan) error {
	for partID, drawing := range plan.drawings {
		if err := a.s.CheckDrawingPictures(ctx, quizID, plan.questions, partID, drawingSizes(drawing.Pictures)); err != nil {
			return hErr(err)
		}
	}
	return nil
}

// gradingLimitError is the refusal past the signed-in daily part cap.
func gradingLimitError() error {
	return limitError("grading_limit", "today's grading limit is reached; it resets at midnight UTC")
}

// reserveGrading counts parts against the signed-in user's daily cap before
// any model call.
func (a *api) reserveGrading(ctx context.Context, parts int) error {
	if err := a.s.ReserveGrading(ctx, userID(ctx), parts); errors.Is(err, store.ErrGradingLimit) {
		return gradingLimitError()
	} else if err != nil {
		return hErr(err)
	}
	return nil
}

const (
	// gradingPartTimeout bounds one part just past the pipeline's own bound: its
	// turn in the model's line (up to 60 s), then a part with working's 120 s.
	gradingPartTimeout = 3*time.Minute + 15*time.Second
	// gradingCheckTimeout bounds a check someone waits on, inside the 100 s the
	// proxy in front allows: a part still running then stays Not marked, and the
	// parts done are kept.
	gradingCheckTimeout = 90 * time.Second
)

// gradingLLM is the grading slot's pin. A part with working thinks at low; the
// pipeline turns thinking off for the rest.
func (a *api) gradingLLM(ctx context.Context, userID string) (resolvedLLM, error) {
	var out resolvedLLM
	if a.modelReg == nil || a.pipe == nil {
		return out, fmt.Errorf("%w: registry or pipeline not configured", store.ErrModelUnavailable)
	}
	cfg, err := a.modelReg.Default(ctx, models.SlotGrading)
	if err != nil {
		return out, fmt.Errorf("%w: %v", store.ErrModelUnavailable, err)
	}
	out.Cfg, out.Rates, out.UserID, out.Thinking = cfg, store.RatesFromConfig(cfg), userID, models.ThinkingLow
	return out, nil
}

// partGrade is a part's marks per marking item, and the AI's comment on it; Flag
// names what code told apart ("copied", "instructions"), which shows as an error.
type partGrade struct {
	Items   []float64
	Comment string
	Flag    string
}

// gradeWithModel marks open parts on the payer's credits, ten at once (Epo
// 2026-11-04). It keeps each part's result: one that fails, or all of them when
// there is nothing to pay with, is absent from grades and stays "Not marked", with
// why in failed (store.AIErrorCredits or store.AIErrorGrade). Nothing retries it.
func (a *api) gradeWithModel(ctx context.Context, payerID, workspaceID string, parts map[string]openPart) (grades map[string]partGrade, failed map[string]string) {
	out := make(map[string]partGrade, len(parts))
	failed = map[string]string{}
	if len(parts) == 0 {
		return out, failed
	}
	llm, charge, reason := a.beginGrading(ctx, payerID, workspaceID)
	if reason != "" {
		for id := range parts {
			failed[id] = reason
		}
		return out, failed
	}
	defer charge.settle(ctx)
	// The parts of one question share its images: each is read once.
	figures := newFigureCache()
	var mu sync.Mutex
	var group errgroup.Group
	group.SetLimit(10)
	// One report a run: a line of failures has one cause, such as credits running
	// out partway.
	var report sync.Once
	for id, part := range parts {
		group.Go(func() error {
			grade, err := a.gradePartSafely(ctx, llm, charge.id, part, figures)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed[id] = store.AIErrorGrade
				if errors.Is(err, store.ErrCreditsExhausted) {
					failed[id] = store.AIErrorCredits
					return nil
				}
				report.Do(func() {
					obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceQuiz, "stage": "grade_part"})
				})
				return nil
			}
			out[id] = grade
			return nil
		})
	}
	_ = group.Wait()
	return out, failed
}

// gradingBatch is how many parts an assignment's marking grades in one call
// (Epo 2026-11-23, bench/grading/reports/2026-11-23-online-batching-and-figures.md),
// and gradingImages the images one call carries at most (Epo 2026-11-23,
// "around like 24", under the 32 a call takes), each image its parts share
// counted once, as the pipeline sends it once (Epo 2026-11-23): a part that
// would pass it starts the next call. One part holds at most 8: its
// question's 4 images and 4 canvases, its drawing in place of the canvas it
// answers on and its drawn sample one of the 4.
const (
	gradingBatch  = 4
	gradingImages = 24
)

// partImages names the images a part adds to a call: its question's images,
// and a drawing's own with its sample's. Parts naming one image share it.
func partImages(part openPart) []string {
	names := make([]string, 0, len(part.figures)+2)
	for _, figure := range part.figures {
		names = append(names, "figure:"+figureKey(figure))
	}
	if len(part.image) > 0 {
		names = append(names, "drawing:"+part.drawing)
		if part.sample.assetID != "" {
			names = append(names, "sample:"+part.sample.assetID)
		}
	}
	return names
}

// packBatches fills calls in order, up to gradingBatch parts and
// gradingImages distinct images each. The parts answering in one canvas (one
// drawing, next to each other in ids: markingOrder) stay in one call (Epo
// 2026-11-24): one that would not fit the call being filled starts the next,
// and only one too big for any call splits.
func packBatches(ids []string, parts map[string]openPart) [][]string {
	var batches [][]string
	var sent map[string]bool
	// fresh counts the images of ids that sent doesn't hold yet.
	fresh := func(ids []string, sent map[string]bool) int {
		names := map[string]bool{}
		for _, id := range ids {
			for _, name := range partImages(parts[id]) {
				if !sent[name] {
					names[name] = true
				}
			}
		}
		return len(names)
	}
	fits := func(ids []string) bool {
		last := len(batches) - 1
		return last >= 0 && len(batches[last])+len(ids) <= gradingBatch && len(sent)+fresh(ids, sent) <= gradingImages
	}
	for start := 0; start < len(ids); {
		end := start + 1
		if drawing := parts[ids[start]].drawing; drawing != "" {
			for end < len(ids) && parts[ids[end]].drawing == drawing {
				end++
			}
		}
		if group := ids[start:end]; len(group) > 1 && !fits(group) && len(group) <= gradingBatch && fresh(group, nil) <= gradingImages {
			batches = append(batches, nil)
			sent = map[string]bool{}
		}
		for _, id := range ids[start:end] {
			if fits([]string{id}) {
				batches[len(batches)-1] = append(batches[len(batches)-1], id)
			} else {
				batches = append(batches, []string{id})
				sent = map[string]bool{}
			}
			for _, name := range partImages(parts[id]) {
				sent[name] = true
			}
		}
		start = end
	}
	return batches
}

// working is the pipeline's has_working: a part marked on its working, which
// the model thinks on. Batches keep those apart from plain parts, as tested;
// the pipeline still decides each call's thinking itself.
var working = regexp.MustCompile(`\\[A-Za-z(\[]|\$[^$\n]+\$|\b[MA]\d\b`)

func hasWorking(part openPart) bool {
	return working.MatchString(part.question) || slices.ContainsFunc(part.markscheme, working.MatchString)
}

// splitWorking splits order's parts into those with working and plain ones,
// each in order. The parts answering in one canvas go together, with working
// when any of them has it, so they stay in one call (Epo 2026-11-24); the
// pipeline thinks on a call when any of its parts has working.
func splitWorking(order []string, parts map[string]openPart) (thinking, plain []string) {
	worked := map[string]bool{}
	for _, part := range parts {
		if part.drawing != "" && hasWorking(part) {
			worked[part.drawing] = true
		}
	}
	for _, id := range order {
		if part, ok := parts[id]; ok && (hasWorking(part) || worked[part.drawing]) {
			thinking = append(thinking, id)
		} else if ok {
			plain = append(plain, id)
		}
	}
	return thinking, plain
}

// gradeInBatches grades an assignment attempt's typed and drawn parts up to
// four and 24 images to a call (/grade-batch) in the order given, parts with
// working apart from plain ones (splitWorking). Quiz checks grade a part a call (gradeWithModel): a check is one
// question. A failed call leaves its parts Not marked; a part whose images
// can't be read, or that the reply breaks, fails alone.
func (a *api) gradeInBatches(ctx context.Context, payerID, workspaceID string, order []string, parts map[string]openPart) (grades map[string]partGrade, failed map[string]string) {
	out := make(map[string]partGrade, len(parts))
	failed = map[string]string{}
	if len(parts) == 0 {
		return out, failed
	}
	llm, charge, reason := a.beginGrading(ctx, payerID, workspaceID)
	if reason != "" {
		for id := range parts {
			failed[id] = reason
		}
		return out, failed
	}
	defer charge.settle(ctx)
	thinking, plain := splitWorking(order, parts)
	batches := append(packBatches(thinking, parts), packBatches(plain, parts)...)
	figures := newFigureCache()
	var mu sync.Mutex
	var group errgroup.Group
	group.SetLimit(10)
	var report sync.Once
	for _, ids := range batches {
		group.Go(func() error {
			graded, errs := a.gradeBatchSafely(ctx, llm, charge.id, ids, parts, figures)
			mu.Lock()
			defer mu.Unlock()
			maps.Copy(out, graded)
			for id, err := range errs {
				failed[id] = store.AIErrorGrade
				if errors.Is(err, store.ErrCreditsExhausted) {
					failed[id] = store.AIErrorCredits
					continue
				}
				report.Do(func() {
					obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceQuiz, "stage": "grade_batch"})
				})
			}
			return nil
		})
	}
	_ = group.Wait()
	return out, failed
}

// gradeBatchSafely makes gradeBatch's panic its parts' failure, as
// gradePartSafely does for one part.
func (a *api) gradeBatchSafely(ctx context.Context, llm resolvedLLM, sessionID string, ids []string, parts map[string]openPart, figures *figureCache) (grades map[string]partGrade, errs map[string]error) {
	defer func() {
		if r := recover(); r != nil {
			err := panicError("grading parts", r)
			grades, errs = nil, map[string]error{}
			for _, id := range ids {
				errs[id] = err
			}
		}
	}()
	return a.gradeBatch(ctx, llm, sessionID, ids, parts, figures)
}

// gradeBatch grades up to four parts in one /grade-batch call: each part's
// grade, or why it failed.
func (a *api) gradeBatch(ctx context.Context, llm resolvedLLM, sessionID string, ids []string, parts map[string]openPart, figures *figureCache) (map[string]partGrade, map[string]error) {
	ctx, cancel := context.WithTimeout(ctx, gradingPartTimeout)
	defer cancel()
	grades := map[string]partGrade{}
	errs := map[string]error{}
	var sent []string
	bodies := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		body, err := a.gradeRequest(ctx, parts[id], figures)
		if err != nil {
			errs[id] = err
			continue
		}
		body["id"] = id
		sent = append(sent, id)
		bodies = append(bodies, body)
	}
	if len(sent) == 0 {
		return grades, errs
	}
	body := map[string]any{"parts": bodies, "spendSessionId": sessionID}
	llm.attach(body)
	var reply struct {
		Parts map[string]gradeReply `json:"parts"`
	}
	raw, err := a.pipe.PostRawUntil(ctx, "/grade-batch", body)
	if err == nil {
		err = json.Unmarshal(raw, &reply)
	}
	for _, id := range sent {
		if err != nil {
			errs[id] = err
			continue
		}
		answer, ok := reply.Parts[id]
		if !ok {
			errs[id] = fmt.Errorf("grading left part %s out", id)
			continue
		}
		grade, partErr := answer.grade(parts[id])
		if partErr != nil {
			errs[id] = partErr
			continue
		}
		grades[id] = grade
	}
	return grades, errs
}

// gradePartSafely makes gradePart's panic that part's failure. It runs on a
// goroutine of its own, where nothing above it catches one, so a panic would stop
// the whole server for everyone.
func (a *api) gradePartSafely(ctx context.Context, llm resolvedLLM, sessionID string, part openPart, figures *figureCache) (grade partGrade, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = panicError("grading a part", r)
		}
	}()
	return a.gradePart(ctx, llm, sessionID, part, figures)
}

// beginGrading resolves the grading pin and opens a provider session on the
// payer's credits, or says why every part fails (store.AIErrorCredits or
// store.AIErrorGrade).
func (a *api) beginGrading(ctx context.Context, payerID, workspaceID string) (resolvedLLM, *spend, string) {
	llm, err := a.gradingLLM(ctx, payerID)
	if err != nil {
		obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceQuiz})
		return llm, nil, store.AIErrorGrade
	}
	charge, err := a.beginProviderSession(ctx, payerID, workspaceID, store.SurfaceQuiz, llm.Rates, store.TokenRates{}, llm.Thinking)
	if err != nil {
		if errors.Is(err, store.ErrCreditsExhausted) {
			return llm, nil, store.AIErrorCredits
		}
		obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceQuiz})
		return llm, nil, store.AIErrorGrade
	}
	return llm, charge, ""
}

// panicError turns a recovered panic into an error that keeps where it happened.
func panicError(what string, recovered any) error {
	return fmt.Errorf("%s panicked: %v\n%s", what, recovered, debug.Stack())
}

func (a *api) gradePart(ctx context.Context, llm resolvedLLM, sessionID string, part openPart, figures *figureCache) (partGrade, error) {
	ctx, cancel := context.WithTimeout(ctx, gradingPartTimeout)
	defer cancel()
	body, err := a.gradeRequest(ctx, part, figures)
	if err != nil {
		return partGrade{}, err
	}
	body["spendSessionId"] = sessionID
	llm.attach(body)
	raw, err := a.pipe.PostRawUntil(ctx, "/grade", body)
	if err != nil {
		return partGrade{}, err
	}
	var reply gradeReply
	if err := json.Unmarshal(raw, &reply); err != nil {
		return partGrade{}, err
	}
	return reply.grade(part)
}

// gradeRequest is a part as /grade and /grade-batch take it: its question, its
// marking items and its answer, or a drawing's marking image after its drawn
// sample answer's (M1, Epo 2026-11-07; Q3), with the question's images.
func (a *api) gradeRequest(ctx context.Context, part openPart, figures *figureCache) (map[string]any, error) {
	items := make([]map[string]any, len(part.markscheme))
	for i, text := range part.markscheme {
		items[i] = map[string]any{"text": text, "marks": part.itemMarks[i]}
	}
	body := map[string]any{"question": part.question, "items": items}
	if len(part.figures) > 0 {
		urls, err := a.questionFigures(ctx, part.sample, part.figures, figures)
		if err != nil {
			return nil, err
		}
		body["figures"] = urls
	}
	if len(part.image) > 0 {
		body["image"] = "data:" + part.imageType + ";base64," + base64.StdEncoding.EncodeToString(part.image)
		if part.sample.assetID != "" {
			sample, err := a.sampleImage(ctx, part.sample)
			if err != nil {
				return nil, err
			}
			body["sampleImage"] = sample
		}
	} else {
		body["answer"] = part.answer
	}
	return body, nil
}

// gradeReply is the pipeline's answer for one part: each item's share, the
// comment and its flag, or why it failed.
type gradeReply struct {
	Shares  []float64 `json:"shares"`
	Comment string    `json:"comment"`
	Flag    string    `json:"flag"`
	Error   string    `json:"error"`
}

// grade is the reply in marks: the model judges none, half or all of an
// item, and items carry their own marks.
func (r gradeReply) grade(part openPart) (partGrade, error) {
	if r.Error != "" {
		return partGrade{}, errors.New(r.Error)
	}
	if len(r.Shares) != len(part.itemMarks) {
		return partGrade{}, fmt.Errorf("grading answered %d items of %d", len(r.Shares), len(part.itemMarks))
	}
	marks := make([]float64, len(r.Shares))
	for i, share := range r.Shares {
		marks[i] = share * part.itemMarks[i]
	}
	return partGrade{Items: marks, Comment: r.Comment, Flag: r.Flag}, nil
}

// applyPartGrade writes a late mark into a part left Not marked.
func applyPartGrade(p map[string]any, grade partGrade) {
	delete(p, "pending")
	p["itemAwards"] = grade.Items
	var awarded float64
	for _, item := range grade.Items {
		awarded += item
	}
	if marks, ok := p["marks"].(float64); ok && awarded > marks {
		awarded = marks
	}
	p["awarded"] = awarded
	if grade.Comment != "" {
		p["aiComment"] = grade.Comment
		if grade.Flag != "" {
			p["aiFlag"] = grade.Flag
		}
	}
}

// gradedWithModel applies the model's marks to the plan's questions. An answered
// open part it has no mark for is "Not marked", counted in the total and not as
// wrong: nothing logs it, and it joins no review.
func gradedWithModel(plan gradePlan, grades map[string]partGrade) ([]map[string]any, float64, float64) {
	open := make(map[string][]float64, len(grades))
	for id, grade := range grades {
		open[id] = grade.Items
	}
	graded := make([]map[string]any, len(plan.questions))
	var correct, total float64
	for i, q := range plan.questions {
		out, awarded, marks := questions.Graded(q, plan.answers, open)
		questions.HideCodingCases(out)
		parts, _ := out["parts"].([]any)
		for _, raw := range parts {
			p, _ := raw.(map[string]any)
			id, _ := p["id"].(string)
			if _, answered := plan.open[id]; !answered {
				continue
			}
			grade, marked := grades[id]
			if !marked {
				p["pending"] = true
				delete(p, "itemAwards")
			} else if grade.Comment != "" {
				p["aiComment"] = grade.Comment
				if grade.Flag != "" {
					p["aiFlag"] = grade.Flag
				}
			}
		}
		graded[i] = out
		correct, total = correct+awarded, total+marks
	}
	return graded, correct, total
}

// gradeSignedIn grades for a signed-in learner under the daily part cap, on
// their own credits (Epo 2026-11-03): whoever starts a job pays. Out of credits,
// or on a failure, the closed parts still mark and the open ones stay unmarked.
func (a *api) gradeSignedIn(ctx context.Context, plan gradePlan, workspaceID string) ([]map[string]any, float64, float64, error) {
	if len(plan.open) > 0 {
		if err := a.reserveGrading(ctx, len(plan.open)); err != nil {
			return nil, 0, 0, err
		}
	}
	marking, cancel := context.WithTimeout(ctx, gradingCheckTimeout)
	defer cancel()
	grades, _ := a.gradeWithModel(marking, userID(ctx), workspaceID, plan.open)
	graded, correct, total := gradedWithModel(plan, grades)
	if total <= 0 {
		return nil, 0, 0, huma.Error422UnprocessableEntity("there are no questions to grade")
	}
	return graded, correct, total, nil
}

func decodeStoredQuestions(raw json.RawMessage) ([]map[string]any, error) {
	var qs []map[string]any
	if len(raw) == 0 {
		return qs, nil
	}
	return qs, json.Unmarshal(raw, &qs)
}

/* ----------------------------------------------------- a shared page's check */

type gradeAnonymousQuizInput struct {
	Token string `path:"token"`
	Body  apimodel.GradeAnonymousQuizReq
}
type gradeAnonymousNoteQuizInput struct {
	Token  string `path:"token"`
	QuizID string `path:"quizId"`
	Body   apimodel.GradeAnonymousQuizReq
}

// registerAnonymousGrading serves POST /api/public/quizzes/{token}/grade and,
// for a quiz embedded in a shared note, POST
// /api/public/notes/{token}/quizzes/{quizId}/grade: a shared page's check, for
// every visitor, signed in or out (Epo 2026-11-05, Q640 B). The browser calls
// them directly, not through the site Worker, so the /api/public/ limit keys on
// the visitor's address. A forged token is refused before the body is read.
func (a *api) registerAnonymousGrading(api huma.API) {
	registerQuestionReads(api, "/api/public/quizzes/{token}", "shared", "Sharing", a.sharedQuestion, a.sharedQuestion)
	registerQuestionReads(api, "/api/public/notes/{token}/quizzes/{quizId}", "embedded", "Sharing", a.embeddedQuestion, a.embeddedQuestion)
	verified := huma.Middlewares{func(ctx huma.Context, next func(huma.Context)) {
		if _, ok := a.s.VerifyShareToken(ctx.Param("token")); !ok {
			_ = huma.WriteErr(api, ctx, http.StatusNotFound, "not found")
			return
		}
		next(ctx)
	}}
	huma.Register(api, huma.Operation{
		OperationID: "gradeAnonymousQuiz", Method: http.MethodPost, Path: "/api/public/quizzes/{token}/grade",
		Summary: "Check one question of a shared quiz; an answered open part stays Not marked", Tags: []string{"Sharing"},
		DefaultStatus: http.StatusOK, MaxBodyBytes: answersMaxBytes, Middlewares: verified,
	}, func(ctx context.Context, in *gradeAnonymousQuizInput) (*gradedQuestionOutput, error) {
		out, err := a.gradeAnonymousQuiz(ctx, in)
		return out, reportHandlerError(ctx, err)
	})
	huma.Register(api, huma.Operation{
		OperationID: "gradeAnonymousNoteQuiz", Method: http.MethodPost, Path: "/api/public/notes/{token}/quizzes/{quizId}/grade",
		Summary: "Check one question of a quiz embedded in a shared note; an answered open part stays Not marked", Tags: []string{"Sharing"},
		DefaultStatus: http.StatusOK, MaxBodyBytes: answersMaxBytes, Middlewares: verified,
	}, func(ctx context.Context, in *gradeAnonymousNoteQuizInput) (*gradedQuestionOutput, error) {
		out, err := a.gradeAnonymousNoteQuiz(ctx, in)
		return out, reportHandlerError(ctx, err)
	})
}

func (a *api) gradeAnonymousQuiz(ctx context.Context, in *gradeAnonymousQuizInput) (*gradedQuestionOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	quiz, err := a.s.AnonymousQuiz(ctx, id)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return a.gradeAnonymous(ctx, id, quiz.Questions, in.Body)
}

// gradeAnonymousNoteQuiz grades a quiz the shared note embeds and references;
// any other quiz is 404.
func (a *api) gradeAnonymousNoteQuiz(ctx context.Context, in *gradeAnonymousNoteQuizInput) (*gradedQuestionOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	stored, err := a.s.AnonymousNoteQuiz(ctx, id, in.QuizID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return a.gradeAnonymous(ctx, in.QuizID, stored, in.Body)
}

// gradeAnonymous checks one question against quiz quizID's stored questions. Closed parts
// mark here; no model reads an open answer, so an answered open part comes back
// Not marked, with the marking points and solution any check reveals. Nothing is
// stored.
func (a *api) gradeAnonymous(ctx context.Context, quizID string, stored json.RawMessage, body apimodel.GradeAnonymousQuizReq) (*gradedQuestionOutput, error) {
	qs, err := decodeStoredQuestions(stored)
	if err != nil {
		return nil, hErr(err)
	}
	q, _, _ := quizQuestion(qs, body.QuestionID)
	if q == nil {
		return nil, noAnswersConfiguredError()
	}
	if q, err = questions.ResolveCalculation(q, "", 0); err != nil {
		return nil, hErr(err)
	}
	plan, err := planGrading([]map[string]any{q}, body.Answers, sampleOwner{})
	if err != nil {
		return nil, gradeRequestError(err)
	}
	if err := a.checkPlanPictures(ctx, quizID, plan); err != nil {
		return nil, err
	}
	graded, correct, total := gradedWithModel(plan, nil)
	if total <= 0 {
		return nil, huma.Error422UnprocessableEntity("there are no questions to grade")
	}
	return &gradedQuestionOutput{Body: apimodel.GradedQuestion{Correct: correct, Total: total, Question: graded[0]}}, nil
}

// sampleImage reads a drawn sample answer's image asset as a data URL. It must be
// a ready, untrashed image of the quiz checked or of the assignment's frozen
// copy, so an author can't have the model read someone else's image (Q693). One
// that isn't, or can't be read, fails the part, which stays Not marked: marking
// without the sample would judge it on less than its author gave. It is Done's
// picture or, once publishing redrew a lost one, the server's
// (DrawnPictureBytes).
func (a *api) sampleImage(ctx context.Context, owner sampleOwner) (string, error) {
	assetID := owner.assetID
	asset, err := a.s.GetEditorAsset(ctx, assetID)
	if err != nil {
		return "", err
	}
	belongs := (owner.materialID != "" && asset.MaterialID == owner.materialID) ||
		(owner.assignmentID != "" && asset.AssignmentID == owner.assignmentID)
	if !belongs || asset.Purpose != "image" || asset.Status != "ready" || asset.Trashed || a.blob == nil {
		return "", fmt.Errorf("drawn sample answer %s is not this quiz's stored image", assetID)
	}
	r, err := a.blob.Open(ctx, asset.ObjectPath)
	if err != nil {
		return "", err
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, fieldlimits.DrawnPictureBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > fieldlimits.DrawnPictureBytes {
		return "", fmt.Errorf("drawn sample answer %s is over the image cap", assetID)
	}
	return "data:" + asset.ContentType + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}
