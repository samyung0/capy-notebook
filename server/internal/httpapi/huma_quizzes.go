package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/copytext"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/review"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type quizOutput struct {
	Body apimodel.Quiz
}
type quizIDInput struct {
	ID string `path:"id"`
}
type quizStudyInput struct {
	Variant uint32 `query:"variant" required:"false"`
	ID      string `path:"id"`
}
type quizDeleteInput struct {
	ID        string `path:"id"`
	RequestID string `query:"requestId" maxLength:"64" doc:"Optional idempotency key for this trash action"`
}
type createQuizInput struct {
	Body apimodel.CreateQuizReq
}
type updateQuizMetadataInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateQuizMetadataReq
}
type updateQuizSharingInput struct {
	ID   string `path:"id"`
	Body apimodel.UpdateStandaloneSharingReq
}
type checkQuizQuestionInput struct {
	Variant uint32 `query:"variant" required:"false"`
	ID      string `path:"id"`
	Body    apimodel.CheckQuizQuestionReq
}
type attemptIDInput struct {
	ID string `path:"id"`
}
type attemptDetailOutput struct {
	Body apimodel.AttemptDetail
}

func (a *api) registerQuizzes(api huma.API) {
	a.registerCoding(api)
	const tag = "Quizzes"
	registerQuestionReads(api, "/api/quizzes/{id}", "quiz", tag, a.quizQuestionRead(false), a.quizQuestionRead(true))
	regWithMaxBody(api, http.MethodPost, "/api/quizzes", "createQuiz", tag, "Create a quiz", http.StatusCreated, materialRequestMaxBytes, a.createQuiz)
	reg(api, http.MethodGet, "/api/quizzes/{id}", "getQuiz", tag, "Get a quiz to view or take, without answers", http.StatusOK, a.getQuiz)
	reg(api, http.MethodGet, "/api/quizzes/{id}/edit", "getQuizForEdit", tag, "Get a quiz with its answers to edit it", http.StatusOK, a.getQuizForEdit)
	reg(api, http.MethodPatch, "/api/quizzes/{id}/metadata", "updateQuizMetadata", tag, "Update quiz metadata", http.StatusOK, a.updateQuizMetadata)
	reg(api, http.MethodPatch, "/api/quizzes/{id}/sharing", "updateQuizSharing", tag, "Update standalone quiz sharing", http.StatusOK, a.updateQuizSharing)
	reg(api, http.MethodDelete, "/api/quizzes/{id}", "deleteQuiz", tag, "Delete a quiz", http.StatusNoContent, a.deleteQuiz)
	regWithMaxBody(api, http.MethodPost, "/api/quizzes/{id}/check", "checkQuizQuestion", tag, "Grade one question of a quiz attempt and record it", http.StatusOK, checkMaxBytes, a.checkQuizQuestion, drawingBodyDeadline)
	reg(api, http.MethodGet, "/api/attempts/{id}", "getAttempt", tag, "Get an attempt's result breakdown", http.StatusOK, a.getAttempt)
}

// getQuiz is the read for viewing and studying: owners, editors and
// link/public visitors alike get answer-free questions (questions.LearnerView).
func (a *api) getQuiz(ctx context.Context, in *quizStudyInput) (*quizOutput, error) {
	if _, err := a.materialRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	a.projectLive(ctx, in.ID)
	res, err := a.s.GetQuiz(ctx, in.ID)
	if err != nil {
		return nil, storedContentError(ctx, in.ID, err)
	}
	out, err := a.quizOutputWithAccess(ctx, in.ID, res)
	if err != nil {
		return nil, err
	}
	// Seeded per viewer and quiz, so a reload keeps each shuffled part's
	// order; the live room's reads keep the order shown. A calculated part's
	// order also follows the run (Study again).
	if err := questions.ResolveCalculations(out.Body.Questions, userID(ctx)+"/"+in.ID, in.Variant); err != nil {
		return nil, hErr(err)
	}
	if out.Body.Questions, err = questions.LearnerViewsRun(out.Body.Questions, userID(ctx)+"/"+in.ID, in.Variant); err != nil {
		return nil, storedContentError(ctx, in.ID, unreadableQuestion(err))
	}
	author, err := a.s.MaterialAuthorOf(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	out.Body.Author = &author
	return out, nil
}

// getQuizForEdit returns the questions with their keys to whoever may edit
// them, the same check as a content edit.
func (a *api) getQuizForEdit(ctx context.Context, in *quizIDInput) (*quizOutput, error) {
	if err := a.assertMaterialOwner(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.GetQuiz(ctx, in.ID)
	if err != nil {
		return nil, storedContentError(ctx, in.ID, err)
	}
	return a.quizOutputWithAccess(ctx, in.ID, res)
}

func (a *api) createQuiz(ctx context.Context, in *createQuizInput) (*quizOutput, error) {
	b := in.Body
	name := string(b.Name)
	if name == "" {
		name = copytext.T(a.userLocale(ctx, userID(ctx)), copytext.UntitledQuiz)
	}
	privacy := b.Privacy
	if privacy == "" || b.WorkspaceID != "" {
		privacy = "private"
	}
	wsID, wsName := b.WorkspaceID, ""
	if wsID != "" {
		if err := a.assertWorkspaceEditor(ctx, wsID); err != nil {
			return nil, hErr(err)
		}
		ws, err := a.s.GetWorkspaceShared(ctx, wsID)
		if err != nil {
			return nil, hErr(err)
		}
		wsName = ws.Name
	}
	res, err := a.s.CreateQuiz(ctx, store.Quiz{
		UserID: userID(ctx), Name: name, WorkspaceID: wsID, WorkspaceName: wsName, Topics: b.Topics,
		Questions: apimodel.EncodeQuestions(b.Questions), Privacy: privacy, TimeLimitMin: nil,
		// A workspace's quiz starts hidden from members until shown (Epo
		// 2026-11-16, every quiz an editor makes).
		Hidden: wsID != "",
	})
	if errors.Is(err, materialdoc.ErrInvalid) {
		// The request's questions, answered as createMaterial does; generated
		// content failing validation keeps its 500 elsewhere.
		return nil, huma.Error400BadRequest(err.Error())
	}
	if err != nil {
		return nil, hErr(err)
	}
	res.CanEdit, res.CanEditContent = true, true
	return &quizOutput{Body: apimodel.FromQuiz(res)}, nil
}

func (a *api) updateQuizMetadata(ctx context.Context, in *updateQuizMetadataInput) (*quizOutput, error) {
	if err := a.assertMaterialOwner(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	coverArt, clearCover, err := in.Body.CoverPatch.Check()
	if err != nil {
		return nil, err
	}
	res, err := a.s.UpdateQuizMetadata(ctx, in.ID, store.QuizMetadataPatch{
		Name: apimodel.Str(in.Body.Name), Topics: in.Body.Topics, Cover: coverArt, ClearCover: clearCover,
		UpdatedBy: userID(ctx),
	})
	if err != nil {
		return nil, hErr(err)
	}
	return a.quizOutputWithAccess(ctx, in.ID, res)
}

// Narrowing is a recovery action a frozen account keeps; the store refuses
// widening.
func (a *api) updateQuizSharing(ctx context.Context, in *updateQuizSharingInput) (*quizOutput, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	material, err := a.s.UpdateStandaloneMaterialPrivacy(
		ctx, userID(ctx), in.ID, "quiz", in.Body.Privacy,
	)
	if err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.GetQuiz(ctx, material.ID)
	if err != nil {
		return nil, storedContentError(ctx, material.ID, err)
	}
	return a.quizOutputWithAccess(ctx, in.ID, res)
}

func (a *api) quizOutputWithAccess(ctx context.Context, id string, res store.Quiz) (*quizOutput, error) {
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), id)
	if err != nil {
		return nil, hErr(err)
	}
	res.IsOwner = role == store.RoleOwner
	if res.CanEdit, res.CanEditContent, err = a.canEditMaterial(ctx, id, role); err != nil {
		return nil, hErr(err)
	}
	out := &quizOutput{Body: apimodel.FromQuiz(res)}
	var assetIDs []string
	for _, q := range out.Body.Questions {
		assetIDs = append(assetIDs, questions.AssetIDs(q)...)
	}
	if out.Body.RemovedAssetIDs, err = a.s.MissingEditorAssetIDs(ctx, assetIDs); err != nil {
		return nil, hErr(err)
	}
	if err := a.signCovers(ctx, out.Body.Cover); err != nil {
		return nil, err
	}
	return out, nil
}

// deleteQuiz moves the quiz material into the trash.
func (a *api) deleteQuiz(ctx context.Context, in *quizDeleteInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	if err := a.assertMaterialOwner(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	op, err := trashOperation(ctx, in.RequestID, agenttools.KindMaterial, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if _, err := a.s.TrashMaterial(ctx, userID(ctx), in.ID, "quiz", op); err != nil {
		return nil, trashError(err)
	}
	return &Empty{}, nil
}

// checkQuizQuestion grades one question and adds it to the learner's attempt,
// starting a new attempt when the browser has none or its id is unknown; the
// response carries the attempt so far, whose id the browser keeps.
func (a *api) checkQuizQuestion(ctx context.Context, in *checkQuizQuestionInput) (*attemptDetailOutput, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	// The quiz must be readable (owner/member or link/public).
	if _, err := a.materialRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	// Grading uses the current projection (D9): live edits project first.
	a.projectLive(ctx, in.ID)
	quiz, err := a.s.GetQuiz(ctx, in.ID)
	if err != nil {
		return nil, storedContentError(ctx, in.ID, err)
	}
	qs, err := decodeStoredQuestions(quiz.Questions)
	if err != nil {
		return nil, hErr(err)
	}
	q, order, marks := quizQuestion(qs, in.Body.QuestionID)
	if q == nil {
		return nil, noAnswersConfiguredError()
	}
	if q, err = questions.ResolveCalculation(q, userID(ctx)+"/"+in.ID, in.Variant); err != nil {
		return nil, hErr(err)
	}
	// A repeated check (a lost response, a second tab) is refused before it
	// costs a grading call, unless a part of it is still Not marked.
	if in.Body.AttemptID != "" {
		held, answers, err := a.s.QuizCheckedQuestion(ctx, userID(ctx), in.ID, in.Body.AttemptID, in.Body.QuestionID)
		if err != nil {
			return nil, hErr(err)
		}
		if held != nil {
			if _, scored := review.QuestionScore(held); scored {
				return nil, huma.Error409Conflict(store.ErrQuestionChecked.Error())
			}
			return a.recheckQuizQuestion(ctx, in, quiz.WorkspaceID, held, answers, order, marks)
		}
	}
	answers := projectedAnswers([]map[string]any{q}, in.Body.Answers)
	plan, err := planGrading([]map[string]any{q}, answers, sampleOwner{materialID: in.ID})
	if err != nil {
		return nil, gradeRequestError(err)
	}
	if err := a.checkPlanPictures(ctx, in.ID, plan); err != nil {
		return nil, err
	}
	// A quick check in a note keeps nothing, drawings included.
	keep := quiz.ParentMaterialID == ""
	if keep && len(plan.drawings) > 0 {
		// Keeping them must fit the learner's storage before marking is paid
		// for (Q694); CheckQuizQuestion's own gate still decides.
		if err := a.s.AssertStorageRoom(ctx, userID(ctx), checkDrawingsSize(plan)); err != nil {
			return nil, hErr(err)
		}
	}
	graded, _, _, err := a.gradeSignedIn(ctx, plan, quiz.WorkspaceID)
	if err != nil {
		return nil, err
	}
	var drawings map[string]store.QuizDrawing
	writes := &drawingWrites{}
	if keep {
		if drawings, err = a.keepCheckDrawings(ctx, writes, plan); err != nil {
			a.dropDrawingWrites(ctx, writes)
			return nil, hErr(err)
		}
	}
	res, err := a.s.CheckQuizQuestion(ctx, userID(ctx), in.ID, store.QuizCheck{
		AttemptID: in.Body.AttemptID, StartedAt: in.Body.StartedAt,
		Answers: answers, Question: graded[0], Order: order, Marks: marks,
		Drawings: drawings, KeySeen: in.Body.KeySeen,
	}, time.Now())
	if err != nil {
		a.dropDrawingWrites(ctx, writes)
	}
	if errors.Is(err, store.ErrQuestionChecked) {
		return nil, huma.Error409Conflict(err.Error())
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &attemptDetailOutput{Body: apimodel.FromAttemptDetail(res)}, nil
}

// recheckQuizQuestion marks what a check left Not marked, once credits are back or
// a failure has passed (Epo 2026-11-05). Only those parts are marked and paid for,
// from the answers first given: the check already showed its key, so a new answer
// is ignored.
func (a *api) recheckQuizQuestion(ctx context.Context, in *checkQuizQuestionInput, workspaceID string, held, answers map[string]any, order []string, marks map[string]float64) (*attemptDetailOutput, error) {
	open := map[string]openPart{}
	// Each drawn part by the part its drawing is stored under: the parts
	// answering in one canvas are marked on its one image.
	drawn := map[string]string{}
	owners := questions.DrawingParts(held)
	parts, _ := held["parts"].([]any)
	for i, raw := range parts {
		p, _ := raw.(map[string]any)
		if pending, _ := p["pending"].(bool); !pending {
			continue
		}
		id, _ := p["id"].(string)
		text, _ := answers[id].(string)
		items, itemMarks := questions.MarkItems(p)
		question, figures := questions.GradingTextAndFigures(held, i)
		open[id] = openPart{question: question, markscheme: items, itemMarks: itemMarks, answer: text, figures: figures,
			sample: sampleOwner{assetID: questions.DrawnSampleImage(p), materialID: in.ID}}
		if owner, ok := owners[id]; ok {
			if given, _ := answers[owner].(map[string]any); given["drawing"] != nil {
				drawn[id] = owner
			}
		}
	}
	// A drawing left Not marked is marked on its kept image; one whose image is
	// gone or unreadable leaves its parts Not marked.
	if len(drawn) > 0 {
		ids := make([]string, 0, len(drawn))
		for _, owner := range drawn {
			ids = append(ids, owner)
		}
		images, err := a.keptDrawingImages(ctx, in.Body.AttemptID, ids)
		if err != nil {
			return nil, hErr(err)
		}
		for id, owner := range drawn {
			image, kept := images[owner]
			if !kept {
				delete(open, id)
				delete(drawn, id)
				continue
			}
			part := open[id]
			part.image, part.imageType, part.drawing = image.data, image.contentType, owner
			open[id] = part
		}
	}
	if err := a.reserveGrading(ctx, len(open)); err != nil {
		return nil, err
	}
	marking, cancel := context.WithTimeout(ctx, gradingCheckTimeout)
	defer cancel()
	grades, _ := a.gradeWithModel(marking, userID(ctx), workspaceID, open)
	remarked := make(map[string]bool, len(grades))
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		id, _ := p["id"].(string)
		if grade, marked := grades[id]; marked {
			applyPartGrade(p, grade)
			remarked[id] = true
		}
	}
	res, err := a.s.CheckQuizQuestion(ctx, userID(ctx), in.ID, store.QuizCheck{
		AttemptID: in.Body.AttemptID, StartedAt: in.Body.StartedAt,
		Answers: answers, Question: held, Order: order, Marks: marks, Remarked: remarked,
		KeySeen: in.Body.KeySeen,
	}, time.Now())
	if errors.Is(err, store.ErrQuestionChecked) {
		return nil, huma.Error409Conflict(err.Error())
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &attemptDetailOutput{Body: apimodel.FromAttemptDetail(res)}, nil
}

// quizQuestion finds a question of the quiz and returns it with the quiz's
// question ids in order and each question's marks.
func quizQuestion(qs []map[string]any, id string) (found map[string]any, order []string, marks map[string]float64) {
	marks = make(map[string]float64, len(qs))
	for _, q := range qs {
		qid, _ := q["id"].(string)
		order = append(order, qid)
		if qid == id {
			found = q
		}
		parts, _ := q["parts"].([]any)
		for _, raw := range parts {
			p, _ := raw.(map[string]any)
			m, _ := p["marks"].(float64)
			marks[qid] += m
		}
	}
	return found, order, marks
}

// projectedAnswers keeps the answers to parts the projection holds. A live
// quiz shows learners every question as typed, but only complete ones are
// projected and marked (D4, Epo 2026-10-10): an answer to an unprojected
// question comes back not marked instead of refusing the attempt.
func projectedAnswers(qs []map[string]any, answers map[string]any) map[string]any {
	known := map[string]bool{}
	for _, q := range qs {
		parts, _ := q["parts"].([]any)
		for _, raw := range parts {
			p, _ := raw.(map[string]any)
			if id, ok := p["id"].(string); ok {
				known[id] = true
			}
		}
	}
	kept := make(map[string]any, len(answers))
	for id, answer := range answers {
		if known[id] {
			kept[id] = answer
		}
	}
	return kept
}

func (a *api) getAttempt(ctx context.Context, in *attemptIDInput) (*attemptDetailOutput, error) {
	res, err := a.s.GetAttempt(ctx, in.ID, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &attemptDetailOutput{Body: apimodel.FromAttemptDetail(res)}, nil
}
