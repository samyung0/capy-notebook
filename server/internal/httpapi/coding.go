package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type codingInputsBody struct {
	Parts map[string]questions.CodingRun `json:"parts"`
}
type codingInputsOutput struct{ Body codingInputsBody }
type quizCodingInput struct {
	ID         string `path:"id"`
	QuestionID string `query:"questionId" required:"true"`
}
type reviewCodingInput struct {
	ID     string `path:"id"`
	ItemID string `query:"itemId" required:"true"`
}
type sharedCodingInput struct {
	Token      string `path:"token"`
	QuestionID string `query:"questionId" required:"true"`
}
type embeddedCodingInput struct {
	Token      string `path:"token"`
	QuizID     string `path:"quizId"`
	QuestionID string `query:"questionId" required:"true"`
}

const codingSummary = "Get hidden inputs for browser execution without expected outputs"

func (a *api) registerCoding(api huma.API) {
	reg(api, http.MethodGet, "/api/quizzes/{id}/coding-inputs", "quizCodingInputs", "Quizzes", codingSummary, http.StatusOK, a.quizCodingInputs)
	reg(api, http.MethodGet, "/api/study/{id}/coding-inputs", "reviewCodingInputs", "Study", codingSummary, http.StatusOK, a.reviewCodingInputs)
	reg(api, http.MethodGet, "/api/assignment-attempts/{id}/coding-inputs", "assignmentCodingInputs", "Assignments", "Get the hidden inputs of a submitted attempt's coding parts still waiting for browser results", http.StatusOK, a.assignmentCodingInputs)
	reg(api, http.MethodPost, "/api/assignment-attempts/{id}/coding-results", "submitAssignmentCodingResults", "Assignments", "Send the browser's outputs for a submitted attempt's waiting coding parts, marked once per part", http.StatusOK, a.submitAssignmentCodingResults)
}

func codingInputs(q map[string]any) (*codingInputsOutput, error) {
	if q == nil {
		return nil, noAnswersConfiguredError()
	}
	return &codingInputsOutput{codingInputsBody{questions.CodingInputs([]map[string]any{q})}}, nil
}

func quizInputs(stored json.RawMessage, id string) (*codingInputsOutput, error) {
	qs, err := decodeStoredQuestions(stored)
	if err != nil {
		return nil, hErr(err)
	}
	q, _, _ := quizQuestion(qs, id)
	return codingInputs(q)
}

func (a *api) quizCodingInputs(ctx context.Context, in *quizCodingInput) (*codingInputsOutput, error) {
	if _, err := a.materialRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	a.projectLive(ctx, in.ID)
	quiz, err := a.s.GetQuiz(ctx, in.ID)
	if err != nil {
		return nil, storedContentError(ctx, in.ID, err)
	}
	return quizInputs(quiz.Questions, in.QuestionID)
}

func (a *api) reviewCodingInputs(ctx context.Context, in *reviewCodingInput) (*codingInputsOutput, error) {
	if _, err := a.materialRead(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	q, _, err := a.s.ReviewQuestion(ctx, in.ID, in.ItemID)
	if errors.Is(err, store.ErrStudyRating) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err != nil {
		return nil, storedContentError(ctx, in.ID, err)
	}
	return codingInputs(q)
}

func (a *api) assignmentCodingInputs(ctx context.Context, in *assignmentIDInput) (*codingInputsOutput, error) {
	parts, err := a.s.AssignmentCodingInputs(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, assignmentError(err)
	}
	return &codingInputsOutput{codingInputsBody{parts}}, nil
}

type codingResultsBody struct {
	// Outputs: per waiting coding part, one output per hidden case in order;
	// null where the run failed.
	Outputs map[string][]*string `json:"outputs"`
}
type codingResultsInput struct {
	ID   string `path:"id"`
	Body codingResultsBody
}

func (a *api) submitAssignmentCodingResults(ctx context.Context, in *codingResultsInput) (*assignmentAttemptOutput, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	res, err := a.s.SubmitCodingResults(ctx, userID(ctx), in.ID, in.Body.Outputs, time.Now())
	if err != nil {
		return nil, assignmentError(err)
	}
	// Staff's count of answers waiting on them, and the member's other tabs.
	a.publishTodo(ctx, append(a.todoAudience(ctx, res.AssignmentID, true), userID(ctx))...)
	return &assignmentAttemptOutput{Body: a.withMarking(res)}, nil
}

func (a *api) bankCodingInputs(ctx context.Context, in *quizIDInput) (*codingInputsOutput, error) {
	if _, err := a.bankAccess(ctx, false); err != nil {
		return nil, err
	}
	q, err := a.cfg.Bank.Get(ctx, in.ID)
	if err != nil {
		return nil, bankHTTPError(err)
	}
	return codingInputs(q.Question)
}

func (a *api) sharedCodingInputs(ctx context.Context, in *sharedCodingInput) (*codingInputsOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	quiz, err := a.s.AnonymousQuiz(ctx, id)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return quizInputs(quiz.Questions, in.QuestionID)
}

func (a *api) embeddedCodingInputs(ctx context.Context, in *embeddedCodingInput) (*codingInputsOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	stored, err := a.s.AnonymousNoteQuiz(ctx, id, in.QuizID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return quizInputs(stored, in.QuestionID)
}
