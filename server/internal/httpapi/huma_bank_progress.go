package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/bank"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/review"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Question-bank progress: signed-in learners check answers on /bank, graded
// here, which keeps each one's latest result, and copy questions into their
// quizzes with the keys (the copy is theirs to edit).
// Read access to the bank is enough to record, and frozen accounts record, as
// in workspace review.

type bankCheckInput struct {
	ID   string `path:"id"`
	Body apimodel.CheckBankQuestionReq
}
type bankMarksOutput struct {
	Body struct {
		Marks map[string]float64 `json:"marks" nullable:"false" doc:"Answered current questions by id: the latest answer's score, 0 to 1"`
	}
}
type bankProgressOutput struct {
	Body struct {
		Topics []bank.TopicProgress `json:"topics" nullable:"false" doc:"Topics with at least one answered current question, the most recently answered first"`
	}
}

// bankSummaryQuestion is one current question on a topic's summary page.
type bankSummaryQuestion struct {
	ID          string     `json:"id"`
	Position    int        `json:"position"`
	Preview     string     `json:"preview"`
	Marks       int        `json:"marks"`
	AnswerTypes []string   `json:"answerTypes" nullable:"false" doc:"The distinct answer types of the question's parts, in part order"`
	Score       *float64   `json:"score" doc:"The latest answer's score for the current content, 0 to 1; null when not answered"`
	ReviewedAt  *time.Time `json:"reviewedAt" doc:"When an editor last marked the question reviewed; null when not reviewed"`
}
type bankSummaryOutput struct {
	Body struct {
		Questions []bankSummaryQuestion `json:"questions" nullable:"false" doc:"The topic's current questions in topic order, with the learner's latest results"`
	}
}
type bankCopyInput struct {
	Body struct {
		QuestionIDs []string               `json:"questionIds" nullable:"false" minItems:"1" maxItems:"20" uniqueItems:"true" doc:"Bank questions to copy, in this order"`
		WorkspaceID string                 `json:"workspaceId" minLength:"1"`
		TopicID     string                 `json:"topicId,omitempty" doc:"Where a new quiz is filed; goes with quizName"`
		TopicName   apimodel.TopicName     `json:"topicName,omitempty" doc:"Files a new quiz in the topic of this name (any case), created when missing; goes with quizName, exclusive with topicId"`
		QuizID      string                 `json:"quizId,omitempty" doc:"An existing quiz in the workspace to append to; exclusive with quizName"`
		QuizName    apimodel.MaterialTitle `json:"quizName,omitempty" doc:"Name of a new quiz; exclusive with quizId"`
	}
}
type bankCopyOutput struct {
	Body struct {
		WorkspaceID string `json:"workspaceId"`
		QuizID      string `json:"quizId"`
	}
}

func (a *api) registerBankProgress(api huma.API) {
	tag := "Question bank"
	reg(api, http.MethodGet, "/api/bank/questions/{id}/coding-inputs", "bankCodingInputs", tag, codingSummary, http.StatusOK, a.bankCodingInputs)
	regWithMaxBody(api, http.MethodPost, "/api/bank/questions/{id}/check", "checkBankQuestion", tag, "Grade and record one question's answers", http.StatusOK, answersMaxBytes, a.bankCheck)
	reg(api, http.MethodGet, "/api/bank/topics/{topicId}/marks", "bankTopicMarks", tag, "Latest scores for a topic's questions", http.StatusOK, a.bankMarks)
	reg(api, http.MethodGet, "/api/bank/topics/{topicId}/summary", "bankTopicSummary", tag, "A topic's questions with the learner's latest results, for its summary page", http.StatusOK, a.bankSummary)
	reg(api, http.MethodGet, "/api/bank/progress", "bankProgress", tag, "Topics the learner has answered questions in", http.StatusOK, a.bankProgress)
	// Unused since 2026-10-25 (no page offers Copy to quiz); kept for future use.
	reg(api, http.MethodPost, "/api/bank/copy", "copyBankQuestions", tag, "Copy bank questions into a workspace quiz", http.StatusOK, a.bankCopy)
}

// bankCheck grades one question's answers on the server, records the
// learner's latest result and returns the question with its key. Browsing
// stays answer-free (questions.LearnerView); Try again is unlimited.
func (a *api) bankCheck(ctx context.Context, in *bankCheckInput) (*gradedQuestionOutput, error) {
	if _, err := a.bankAccess(ctx, false); err != nil {
		return nil, err
	}
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	q, err := a.cfg.Bank.Get(ctx, in.ID)
	if err != nil {
		return nil, bankHTTPError(err)
	}
	plan, err := planGrading([]map[string]any{q.Question}, in.Body.Answers, sampleOwner{})
	if err != nil {
		return nil, gradeRequestError(err)
	}
	if err := a.checkPlanPictures(ctx, "", plan); err != nil {
		return nil, err
	}
	graded, correct, total, err := a.gradeSignedIn(ctx, plan, "")
	if err != nil {
		return nil, err
	}
	// A part left Not marked records no score.
	if _, scored := review.QuestionScore(graded[0]); scored {
		if err := a.s.RecordBankAnswer(ctx, userID(ctx), in.ID, q.TopicID, review.QuestionHash(q.Question), correct/total, time.Now()); err != nil {
			return nil, hErr(err)
		}
	}
	return &gradedQuestionOutput{Body: apimodel.GradedQuestion{Correct: correct, Total: total, Question: graded[0]}}, nil
}

func (a *api) bankMarks(ctx context.Context, in *bankTopicInput) (*bankMarksOutput, error) {
	if _, err := a.bankAccess(ctx, false); err != nil {
		return nil, err
	}
	hashes, err := a.cfg.Bank.TopicHashes(ctx, in.TopicID)
	if err != nil {
		return nil, bankHTTPError(err)
	}
	out := &bankMarksOutput{}
	out.Body.Marks, err = a.s.BankMarks(ctx, userID(ctx), in.TopicID, hashes)
	return out, hErr(err)
}

// bankSummary lists every current question of a topic, unpaged, with the
// learner's latest score where it matches the question's current content.
func (a *api) bankSummary(ctx context.Context, in *bankTopicInput) (*bankSummaryOutput, error) {
	if _, err := a.bankAccess(ctx, false); err != nil {
		return nil, err
	}
	rows, err := a.cfg.Bank.List(ctx, in.TopicID)
	if err != nil {
		return nil, bankHTTPError(err)
	}
	hashes := map[string]string{}
	for _, r := range rows {
		hashes[r.ID] = r.Hash
	}
	marks, err := a.s.BankMarks(ctx, userID(ctx), in.TopicID, hashes)
	if err != nil {
		return nil, hErr(err)
	}
	out := &bankSummaryOutput{}
	out.Body.Questions = make([]bankSummaryQuestion, 0, len(rows))
	for _, r := range rows {
		q := bankSummaryQuestion{ID: r.ID, Position: r.Position, Preview: r.Preview, Marks: r.Marks, AnswerTypes: r.AnswerTypes, ReviewedAt: r.ReviewedAt}
		if score, ok := marks[r.ID]; ok {
			q.Score = &score
		}
		out.Body.Questions = append(out.Body.Questions, q)
	}
	return out, nil
}

func (a *api) bankProgress(ctx context.Context, _ *struct{}) (*bankProgressOutput, error) {
	if _, err := a.bankAccess(ctx, false); err != nil {
		return nil, err
	}
	results, err := a.s.BankResults(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	out := &bankProgressOutput{}
	out.Body.Topics, err = a.cfg.Bank.Progress(ctx, results)
	return out, bankHTTPError(err)
}

// bankCopy copies bank questions, unchanged and each credited from the bank's
// sources, into a new quiz or the end of one in a workspace the learner edits.
// No frontend calls it since 2026-10-25; kept for a future Copy to quiz.
func (a *api) bankCopy(ctx context.Context, in *bankCopyInput) (*bankCopyOutput, error) {
	if _, err := a.bankAccess(ctx, false); err != nil {
		return nil, err
	}
	b := in.Body
	name := strings.TrimSpace(string(b.QuizName))
	topicName := strings.TrimSpace(string(b.TopicName))
	switch {
	case (name == "") == (b.QuizID == ""):
		return nil, huma.Error422UnprocessableEntity("give exactly one of quizId or quizName")
	case (b.TopicID != "" || topicName != "") && b.QuizID != "":
		return nil, huma.Error422UnprocessableEntity("topicId and topicName file a new quiz; they go with quizName")
	case b.TopicID != "" && topicName != "":
		return nil, huma.Error422UnprocessableEntity("give at most one of topicId or topicName")
	}
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	if err := a.assertWorkspaceEditor(ctx, b.WorkspaceID); err != nil {
		return nil, hErr(err)
	}
	copied, provenance, err := a.bankCopies(ctx, b.QuestionIDs)
	if err != nil {
		return nil, bankHTTPError(err)
	}
	out := &bankCopyOutput{}
	out.Body.WorkspaceID = b.WorkspaceID
	if b.QuizID == "" {
		out.Body.QuizID, err = a.bankCopyToNewQuiz(ctx, b.WorkspaceID, b.TopicID, topicName, name, copied, provenance)
	} else {
		out.Body.QuizID, err = b.QuizID, a.bankCopyIntoQuiz(ctx, b.WorkspaceID, b.QuizID, copied, provenance)
	}
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (a *api) bankCopyToNewQuiz(ctx context.Context, workspaceID, topicID, topicName, name string, copied []map[string]any, provenance *store.Provenance) (string, error) {
	ws, err := a.s.GetWorkspaceShared(ctx, workspaceID)
	if err != nil {
		return "", hErr(err)
	}
	var topic *string
	if topicID != "" {
		ok, err := a.s.TopicInWorkspace(ctx, topicID, workspaceID)
		if err != nil {
			return "", hErr(err)
		}
		if !ok {
			return "", huma.Error422UnprocessableEntity("topicId is not a topic of this workspace")
		}
		topic = &topicID
	}
	raw, err := json.Marshal(copied)
	if err != nil {
		return "", hErr(err)
	}
	mt, err := a.s.CreateMaterialDraft(ctx, store.MaterialDraft{
		ActorUserID: userID(ctx), WorkspaceID: workspaceID, WorkspaceName: ws.Name, Kind: "quiz",
		Title: name, Questions: raw, TopicID: topic, TopicName: topicName, Provenance: provenance,
		// Hidden from members until shown (Epo 2026-11-16, every quiz an
		// editor makes).
		Hidden: true,
	})
	if errors.Is(err, materialdoc.ErrInvalid) {
		return "", huma.Error422UnprocessableEntity(err.Error())
	}
	return mt.ID, hErr(err)
}

// bankCopyIntoQuiz appends through the document authority, which writes the
// questions and the merged credits together, as the chat's edits do.
func (a *api) bankCopyIntoQuiz(ctx context.Context, workspaceID, quizID string, copied []map[string]any, provenance *store.Provenance) error {
	quiz, err := a.s.GetMaterial(ctx, quizID)
	if err != nil || quiz.Kind != "quiz" || quiz.WorkspaceID != workspaceID {
		return huma.Error404NotFound("quizId is not a quiz in this workspace")
	}
	// The learner's and the quiz owner's accounts, as for any content edit.
	if err := a.editErr(ctx, quiz.OwnerUserID); err != nil {
		return hErr(store.HideOtherAccountLock(err, userID(ctx)))
	}
	if err := a.s.StorageFullErr(ctx, quiz.OwnerUserID); err != nil {
		return hErr(err)
	}
	commands, err := bankAppendCommands(quiz.Content, copied)
	if err != nil {
		return hErr(err)
	}
	normalized, err := normalizeMaterialCommands("quiz", commands, nil)
	if err != nil {
		return documentHTTPError(err)
	}
	if provenance != nil {
		var code string
		if provenance, code, err = mergeProvenance(quiz.Provenance, provenance); err != nil {
			return conflictError(code, err.Error())
		}
		// A quiz a note embeds shares the note's footer.
		if code, err = a.checkFooterLicence(ctx, quiz, provenance, nil); err != nil {
			if code == "" {
				return hErr(err)
			}
			return conflictError(code, err.Error())
		}
	}
	hash, err := store.RequestHash(map[string]any{"target": quizID, "commands": normalized, "provenance": provenance})
	if err != nil {
		return hErr(err)
	}
	_, err = a.s.EditDocument(ctx, userID(ctx), store.DocumentTarget{Kind: agenttools.KindMaterial, ID: quizID}, normalized, provenance,
		store.DocumentOperation{ID: "bank_copy_" + rand.Text(), RequestHash: hash, ToolVersion: 1})
	return documentHTTPError(err)
}

// documentHTTPError maps the document authority's answers for browser routes.
func documentHTTPError(err error) error {
	var refusal *store.EditRefusal
	switch {
	case err == nil:
		return nil
	case errors.As(err, &refusal):
		return conflictError(string(refusal.Code), refusal.Message)
	case errors.Is(err, store.ErrAuthorityUnavailable):
		// The cause rides along, so an expected one (a room being reset) is not reported.
		return &handlerError{error: huma.Error503ServiceUnavailable("the document authority is unavailable"), cause: err}
	}
	return hErr(err)
}

// bankCopies reads bank questions for a copy, unchanged and in order, with
// each one's credit resolved from the bank's sources and kept under the
// question's id. An unknown or retracted id is bank.ErrNotFound.
func (a *api) bankCopies(ctx context.Context, ids []string) ([]map[string]any, *store.Provenance, error) {
	details, err := a.cfg.Bank.GetMany(ctx, ids)
	if err != nil {
		return nil, nil, err
	}
	copied := make([]map[string]any, 0, len(details))
	credits := map[string]store.QuestionCredit{}
	for _, d := range details {
		copied = append(copied, d.Question)
		sources, err := a.cfg.Bank.Provenance(ctx, d.Sources)
		if err != nil {
			return nil, nil, err
		}
		if sources != nil {
			id, _ := d.Question["id"].(string)
			credits[id] = store.QuestionCredit{Books: sources.Books, Web: sources.Web}
		}
	}
	if len(credits) == 0 {
		return copied, nil, nil
	}
	provenance := &store.Provenance{Books: []store.ProvenanceBook{}, Questions: credits}
	// Bounds the record and computes each credit's licence line.
	if _, err := validateStoredProvenance(provenance); err != nil {
		return nil, nil, fmt.Errorf("%w: %v", bank.ErrUnavailable, err)
	}
	return copied, provenance, nil
}

// bankAppendCommands appends the copied questions, in order, after the quiz's
// last question.
func bankAppendCommands(content string, copied []map[string]any) ([]json.RawMessage, error) {
	existing, _, err := materialdoc.ExtractQuiz(content)
	if err != nil {
		return nil, err
	}
	var present []map[string]any
	if err := json.Unmarshal(existing, &present); err != nil {
		return nil, err
	}
	var after *string
	if n := len(present); n > 0 {
		if id, ok := present[n-1]["id"].(string); ok {
			after = &id
		}
	}
	commands := make([]json.RawMessage, 0, len(copied))
	for _, q := range copied {
		command, err := json.Marshal(map[string]any{"type": "add_question", "question": q, "after_question_id": after})
		if err != nil {
			return nil, err
		}
		commands = append(commands, command)
		if id, ok := q["id"].(string); ok {
			after = &id
		}
	}
	return commands, nil
}
