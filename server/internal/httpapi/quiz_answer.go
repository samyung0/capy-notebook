package httpapi

import (
	"context"
	"encoding/json"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type quizQuestionInput struct {
	Variant    uint32 `query:"variant" required:"false"`
	ID         string `path:"id"`
	QuestionID string `query:"questionId" required:"true"`
}
type sharedQuestionInput struct {
	Token      string `path:"token"`
	QuestionID string `query:"questionId" required:"true"`
}
type embeddedQuestionInput struct {
	Token      string `path:"token"`
	QuizID     string `path:"quizId"`
	QuestionID string `query:"questionId" required:"true"`
}

type questionAnswerOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         map[string]any
}

// Both reads select exactly one practice question under the quiz's access
// rules. Neither runs a check or writes study progress. inputs serves the
// coding inputs, answer Show answer: the app's refuses a graded quiz.
func registerQuestionReads[I any](api huma.API, path, name, tag string, inputs, answer func(context.Context, *I) (map[string]any, error)) {
	reg(api, http.MethodGet, path+"/coding-inputs", name+"CodingInputs", tag, codingSummary, http.StatusOK, func(ctx context.Context, in *I) (*codingInputsOutput, error) {
		q, err := inputs(ctx, in)
		if err != nil {
			return nil, err
		}
		return codingInputs(q)
	})
	reg(api, http.MethodGet, path+"/answer", name+"QuestionAnswer", tag, "Show one practice answer without checking it", http.StatusOK, func(ctx context.Context, in *I) (*questionAnswerOutput, error) {
		q, err := answer(ctx, in)
		if err != nil {
			return nil, err
		}
		// Public links display the canonical first example.
		if err := questions.ResolveCalculations([]map[string]any{q}, "", 0); err != nil {
			return nil, hErr(err)
		}
		questions.HideCodingCases(q)
		return &questionAnswerOutput{Body: q, CacheControl: "no-store"}, nil
	})
}

func practiceAnswer(stored json.RawMessage, id string) (map[string]any, error) {
	qs, err := decodeStoredQuestions(stored)
	if err != nil {
		return nil, hErr(err)
	}
	q, _, _ := quizQuestion(qs, id)
	if q == nil {
		return nil, noAnswersConfiguredError()
	}
	return q, nil
}

// quizQuestionRead reads one question of a quiz its reader may open. Only Show
// answer (practice) refuses a graded quiz's: its coding inputs stay readable,
// so staff Practice on a graded quiz still checks (Epo 2026-12-17).
func (a *api) quizQuestionRead(practice bool) func(context.Context, *quizQuestionInput) (map[string]any, error) {
	return func(ctx context.Context, in *quizQuestionInput) (map[string]any, error) {
		if _, err := a.materialRead(ctx, in.ID); err != nil {
			return nil, hErr(err)
		}
		a.projectLive(ctx, in.ID)
		quiz, err := a.s.GetQuiz(ctx, in.ID)
		if err != nil {
			return nil, storedContentError(ctx, in.ID, err)
		}
		if practice && quiz.Graded {
			return nil, hErr(store.ErrNotFound)
		}
		q, err := practiceAnswer(quiz.Questions, in.QuestionID)
		if err != nil {
			return nil, err
		}
		if err := questions.ResolveCalculations([]map[string]any{q}, userID(ctx)+"/"+in.ID, in.Variant); err != nil {
			return nil, hErr(err)
		}
		return q, nil
	}
}

func (a *api) sharedQuestion(ctx context.Context, in *sharedQuestionInput) (map[string]any, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	quiz, err := a.s.AnonymousQuiz(ctx, id)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return practiceAnswer(quiz.Questions, in.QuestionID)
}

func (a *api) embeddedQuestion(ctx context.Context, in *embeddedQuestionInput) (map[string]any, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	stored, err := a.s.AnonymousNoteQuiz(ctx, id, in.QuizID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return practiceAnswer(stored, in.QuestionID)
}
