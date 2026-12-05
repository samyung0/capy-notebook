package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Item banks (Epo 2026-11-14; reworked 2026-12-03, todo-question-banks.md):
// banks belong to people, each account with one default bank, and reach a
// workspace's owner and editors through a share, a viewer through a redeemed
// link, and every signed-in account as a viewer while public
// (store.ItemBank). Routes name a bank by its id; one the caller does not
// read is not found, one they read without the role a route needs forbidden.

type bankIDPath struct {
	BankID string `path:"bankId" maxLength:"64"`
}

type itemBanksOutput struct {
	Body struct {
		Items []store.ItemBank `json:"items" nullable:"false"`
	}
}

type workspaceItemBanksInput struct {
	ID string `path:"id" maxLength:"64" doc:"A workspace the caller owns or edits as a member"`
}

type itemBankOutput struct {
	Body store.ItemBank
}

// CreateItemBankReq makes a bank (New bank).
type CreateItemBankReq struct {
	Name        apimodel.ItemBankName        `json:"name" minLength:"1"`
	Description apimodel.ItemBankDescription `json:"description"`
	WorkspaceID string                       `json:"workspaceId,omitempty" maxLength:"64" doc:"Also share it with this workspace to edit; the caller owns or edits it as a member"`
}

type createItemBankInput struct {
	Body CreateItemBankReq
}

// UpdateItemBankReq changes a bank's settings; a field left out stays.
type UpdateItemBankReq struct {
	Name        *apimodel.ItemBankName        `json:"name,omitempty" minLength:"1" doc:"Not for the default bank"`
	Description *apimodel.ItemBankDescription `json:"description,omitempty"`
	Privacy     *store.ItemBankPrivacy        `json:"privacy,omitempty"`
	apimodel.CoverPatch
}

type updateItemBankInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   UpdateItemBankReq
}

type itemBankShareInput struct {
	BankID      string `path:"bankId" maxLength:"64"`
	WorkspaceID string `path:"workspaceId" maxLength:"64"`
}

// ShareItemBankReq is what a workspace's staff may do with the bank.
type ShareItemBankReq struct {
	Role store.ItemBankShareRole `json:"role"`
}

type shareItemBankInput struct {
	BankID      string `path:"bankId" maxLength:"64"`
	WorkspaceID string `path:"workspaceId" maxLength:"64"`
	Body        ShareItemBankReq
}

// DuplicateItemBankReq names the copy; empty names it "<name> copy".
type DuplicateItemBankReq struct {
	Name apimodel.ItemBankName `json:"name,omitempty"`
}

type duplicateItemBankInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   DuplicateItemBankReq
}

// CopyItemBankQuestionsReq copies (or moves) picked questions to another bank.
type CopyItemBankQuestionsReq struct {
	TargetBankID string `json:"targetBankId" minLength:"1" maxLength:"64" doc:"A bank the caller edits"`
	// maxItems is fieldlimits.BankQuestionIDs, Pro's questions per bank.
	QuestionIDs []string `json:"questionIds" nullable:"false" minItems:"1" maxItems:"2000" uniqueItems:"true"`
	Move        bool     `json:"move,omitempty" doc:"Also delete them from this bank, which the caller edits"`
}

type copyItemBankQuestionsInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   CopyItemBankQuestionsReq
}

type copyItemBankQuestionsOutput struct {
	Body struct {
		Count int `json:"count" doc:"Questions copied"`
	}
}

type itemBankListInput struct {
	BankID    string `path:"bankId" maxLength:"64"`
	Q         string `query:"q" maxLength:"200" doc:"Words the question's text or answers hold"`
	Tags      string `query:"tags" maxLength:"2000" doc:"Comma-separated: questions holding any of these tags"`
	Ascending bool   `query:"ascending" doc:"Oldest first; a search ranks by relevance"`
	Limit     int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor    string `query:"cursor" doc:"Opaque cursor from the previous page"`
}

type itemBankListOutput struct {
	Body store.ItemBankPage
}

type itemBankTagsOutput struct {
	Body struct {
		Tags []store.ItemBankTag `json:"tags" nullable:"false"`
	}
}

// ItemBankQuestionReq is a bank question's content and tags. Images it names
// that the caller may read are copied into the bank. Topics are a workspace's
// and are dropped.
type ItemBankQuestionReq struct {
	Question map[string]any `json:"question" doc:"A question in the shared question format, as a quiz holds it"`
	// maxItems is fieldlimits.BankQuestionTags.
	Tags []apimodel.TagValue `json:"tags" maxItems:"10" nullable:"false" doc:"Free-text tags, without commas"`
}

type createItemBankQuestionInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   ItemBankQuestionReq
}

type itemBankQuestionPath struct {
	BankID string `path:"bankId" maxLength:"64"`
	ID     string `path:"id" maxLength:"64"`
}

type updateItemBankQuestionInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	ID     string `path:"id" maxLength:"64"`
	Body   ItemBankQuestionReq
}

type itemBankQuestionOutput struct {
	Body store.ItemBankQuestion
}

// BankQuizReq makes a quiz from picked bank questions (Add quiz's From the
// bank).
type BankQuizReq struct {
	WorkspaceID string `json:"workspaceId" minLength:"1" maxLength:"64" doc:"The workspace the quiz is made in; the caller edits it"`
	// maxItems is fieldlimits.QuizParts: every question holds a part.
	QuestionIDs []string                    `json:"questionIds" nullable:"false" minItems:"1" maxItems:"150" uniqueItems:"true" doc:"Bank questions to copy, in this order"`
	Title       apimodel.MaterialTitle      `json:"title" minLength:"1"`
	GradedQuiz  *apimodel.AssignmentFormReq `json:"gradedQuiz,omitempty" doc:"The New graded quiz dialog's settings (CreateMaterialReq.gradedQuiz): the quiz is made with the graded quiz that owns it (assignmentId)"`
}

type createBankQuizInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   BankQuizReq
}

// BankQuestionsCopyReq copies picked bank questions for a quiz's editor
// (the editor's From the bank).
type BankQuestionsCopyReq struct {
	BankID string `json:"bankId" minLength:"1" maxLength:"64" doc:"A bank the caller reads"`
	// maxItems is fieldlimits.QuizParts: every question holds a part.
	QuestionIDs []string `json:"questionIds" nullable:"false" minItems:"1" maxItems:"150" uniqueItems:"true" doc:"Bank questions to copy, in this order"`
}

type copyBankQuestionsInput struct {
	ID   string `path:"id" maxLength:"64" doc:"The quiz the copies are for"`
	Body BankQuestionsCopyReq
}

type copyBankQuestionsOutput struct {
	Body struct {
		Questions []map[string]any `json:"questions" nullable:"false" doc:"The copies in the shared question format, in the order asked, for the editor to insert through the quiz's live rooms"`
	}
}

func (a *api) registerItemBanks(api huma.API) {
	const tag = "Item banks"
	reg(api, http.MethodGet, "/api/item-banks", "listItemBanks", tag,
		"Every bank the caller reaches: their default, their own A–Z, then the others A–Z", http.StatusOK, a.listItemBanks)
	reg(api, http.MethodPost, "/api/item-banks", "createItemBank", tag,
		"Make a bank of the caller's, optionally shared with a workspace to edit", http.StatusCreated, a.createItemBank)
	reg(api, http.MethodGet, "/api/workspaces/{id}/item-banks", "listWorkspaceItemBanks", tag,
		"The banks shared with a workspace, for its owner and editors", http.StatusOK, a.listWorkspaceItemBanks)
	reg(api, http.MethodGet, "/api/item-banks/{bankId}", "getItemBank", tag,
		"One bank the caller reaches", http.StatusOK, a.getItemBank)
	reg(api, http.MethodPatch, "/api/item-banks/{bankId}", "updateItemBank", tag,
		"Rename, describe or change the privacy of a bank of the caller's", http.StatusOK, a.updateItemBank)
	reg(api, http.MethodDelete, "/api/item-banks/{bankId}", "deleteItemBank", tag,
		"Delete a bank of the caller's for good; the default bank stays (422)", http.StatusNoContent, a.deleteItemBank)
	reg(api, http.MethodPut, "/api/item-banks/{bankId}/shares/{workspaceId}", "shareItemBank", tag,
		"Share a bank of the caller's with a workspace they own or edit, or change the share's role", http.StatusOK, a.shareItemBank)
	reg(api, http.MethodDelete, "/api/item-banks/{bankId}/shares/{workspaceId}", "unshareItemBank", tag,
		"Stop sharing a bank of the caller's with a workspace", http.StatusNoContent, a.unshareItemBank)
	reg(api, http.MethodPost, "/api/item-banks/{bankId}/duplicate", "duplicateItemBank", tag,
		"Copy a bank the caller reads, images and all, into a new bank of theirs", http.StatusCreated, a.duplicateItemBank)
	reg(api, http.MethodPost, "/api/item-banks/{bankId}/questions/copy", "copyItemBankQuestions", tag,
		"Copy or move picked questions into another bank the caller edits", http.StatusOK, a.copyItemBankQuestions)
	reg(api, http.MethodGet, "/api/item-banks/{bankId}/questions", "listItemBankQuestions", tag,
		"A bank's questions, newest first, a page at a time, with the filtered count", http.StatusOK, a.listItemBankQuestions)
	reg(api, http.MethodGet, "/api/item-banks/{bankId}/tags", "listItemBankTags", tag,
		"Every tag a bank's questions hold, with how many hold it", http.StatusOK, a.listItemBankTags)
	regWithMaxBody(api, http.MethodPost, "/api/item-banks/{bankId}/questions", "createItemBankQuestion", tag,
		"Copy a question into a bank the caller edits", http.StatusCreated, materialRequestMaxBytes, a.createItemBankQuestion)
	regWithMaxBody(api, http.MethodPut, "/api/item-banks/{bankId}/questions/{id}", "updateItemBankQuestion", tag,
		"Replace a bank question and its tags", http.StatusOK, materialRequestMaxBytes, a.updateItemBankQuestion)
	reg(api, http.MethodDelete, "/api/item-banks/{bankId}/questions/{id}", "deleteItemBankQuestion", tag,
		"Delete a bank question", http.StatusNoContent, a.deleteItemBankQuestion)
	reg(api, http.MethodPost, "/api/item-banks/{bankId}/quizzes", "createBankQuiz", tag,
		"Copy picked bank questions, images and all, into a new quiz in a workspace the caller edits", http.StatusCreated, a.createBankQuiz)
	reg(api, http.MethodPost, "/api/quizzes/{id}/bank-questions", "copyBankQuestionsToQuiz", tag,
		"Copy picked bank questions, images and all, for a quiz the caller edits; the editor inserts the copies itself", http.StatusOK, a.copyBankQuestionsToQuiz)
}

func (a *api) listItemBanks(ctx context.Context, _ *struct{}) (*itemBanksOutput, error) {
	banks, err := a.s.ItemBanks(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signBankCovers(ctx, banks); err != nil {
		return nil, err
	}
	out := &itemBanksOutput{}
	out.Body.Items = banks
	return out, nil
}

func (a *api) listWorkspaceItemBanks(ctx context.Context, in *workspaceItemBanksInput) (*itemBanksOutput, error) {
	banks, err := a.s.WorkspaceItemBanks(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signBankCovers(ctx, banks); err != nil {
		return nil, err
	}
	out := &itemBanksOutput{}
	out.Body.Items = banks
	return out, nil
}

func (a *api) createItemBank(ctx context.Context, in *createItemBankInput) (*itemBankOutput, error) {
	name := strings.TrimSpace(string(in.Body.Name))
	if name == "" {
		return nil, huma.Error422UnprocessableEntity("a bank needs a name")
	}
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	bank, err := a.s.CreateItemBank(ctx, userID(ctx), name, strings.TrimSpace(string(in.Body.Description)), in.Body.WorkspaceID)
	if err != nil {
		return nil, bankError(err)
	}
	return a.bankOutput(ctx, bank)
}

func (a *api) getItemBank(ctx context.Context, in *bankIDPath) (*itemBankOutput, error) {
	bank, err := a.s.GetItemBank(ctx, userID(ctx), in.BankID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.bankOutput(ctx, bank)
}

func (a *api) updateItemBank(ctx context.Context, in *updateItemBankInput) (*itemBankOutput, error) {
	var patch store.ItemBankPatch
	if in.Body.Name != nil {
		name := strings.TrimSpace(string(*in.Body.Name))
		if name == "" {
			return nil, huma.Error422UnprocessableEntity("a bank needs a name")
		}
		patch.Name = &name
	}
	if in.Body.Description != nil {
		description := strings.TrimSpace(string(*in.Body.Description))
		patch.Description = &description
	}
	patch.Privacy = in.Body.Privacy
	var err error
	if patch.Cover, patch.ClearCover, err = in.Body.CoverPatch.Check(); err != nil {
		return nil, err
	}
	// Narrowing its privacy and removing its cover are what a frozen account
	// keeps; the store refuses the rest of a frozen account's changes against
	// the privacy it reads.
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	bank, err := a.s.UpdateItemBank(ctx, userID(ctx), in.BankID, patch)
	if err != nil {
		return nil, bankError(err)
	}
	return a.bankOutput(ctx, bank)
}

func (a *api) deleteItemBank(ctx context.Context, in *bankIDPath) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	if err := a.s.DeleteItemBank(ctx, userID(ctx), in.BankID); err != nil {
		return nil, bankError(err)
	}
	return &Empty{}, nil
}

func (a *api) shareItemBank(ctx context.Context, in *shareItemBankInput) (*itemBankOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	bank, err := a.s.ShareItemBank(ctx, userID(ctx), in.BankID, in.WorkspaceID, in.Body.Role)
	if err != nil {
		return nil, bankError(err)
	}
	return a.bankOutput(ctx, bank)
}

func (a *api) unshareItemBank(ctx context.Context, in *itemBankShareInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	if err := a.s.UnshareItemBank(ctx, userID(ctx), in.BankID, in.WorkspaceID); err != nil {
		return nil, bankError(err)
	}
	return &Empty{}, nil
}

func (a *api) duplicateItemBank(ctx context.Context, in *duplicateItemBankInput) (*itemBankOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	bank, err := a.s.DuplicateItemBank(ctx, userID(ctx), in.BankID, strings.TrimSpace(string(in.Body.Name)))
	if err != nil {
		return nil, bankError(err)
	}
	return a.bankOutput(ctx, bank)
}

func (a *api) copyItemBankQuestions(ctx context.Context, in *copyItemBankQuestionsInput) (*copyItemBankQuestionsOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	n, err := a.s.CopyItemBankQuestions(ctx, userID(ctx), in.BankID, in.Body.TargetBankID, in.Body.QuestionIDs, in.Body.Move)
	if err != nil {
		return nil, bankError(err)
	}
	out := &copyItemBankQuestionsOutput{}
	out.Body.Count = n
	return out, nil
}

func (a *api) listItemBankQuestions(ctx context.Context, in *itemBankListInput) (*itemBankListOutput, error) {
	page, err := a.s.ListItemBankQuestions(ctx, userID(ctx), in.BankID, store.ItemBankFilter{
		Query: in.Q, Tags: commaValues(in.Tags), Ascending: in.Ascending, Limit: in.Limit, Cursor: in.Cursor,
	})
	if err != nil {
		return nil, hErr(err)
	}
	return &itemBankListOutput{Body: page}, nil
}

func (a *api) listItemBankTags(ctx context.Context, in *bankIDPath) (*itemBankTagsOutput, error) {
	tags, err := a.s.ItemBankTags(ctx, userID(ctx), in.BankID)
	if err != nil {
		return nil, hErr(err)
	}
	out := &itemBankTagsOutput{}
	out.Body.Tags = tags
	return out, nil
}

func (a *api) createItemBankQuestion(ctx context.Context, in *createItemBankQuestionInput) (*itemBankQuestionOutput, error) {
	tags, err := checkBankQuestion(in.Body)
	if err != nil {
		return nil, err
	}
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	item, err := a.s.CreateItemBankQuestion(ctx, userID(ctx), in.BankID, in.Body.Question, tags)
	if err != nil {
		return nil, bankError(err)
	}
	return &itemBankQuestionOutput{Body: item}, nil
}

func (a *api) updateItemBankQuestion(ctx context.Context, in *updateItemBankQuestionInput) (*itemBankQuestionOutput, error) {
	tags, err := checkBankQuestion(in.Body)
	if err != nil {
		return nil, err
	}
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	item, err := a.s.UpdateItemBankQuestion(ctx, userID(ctx), in.BankID, in.ID, in.Body.Question, tags)
	if err != nil {
		return nil, bankError(err)
	}
	return &itemBankQuestionOutput{Body: item}, nil
}

func (a *api) deleteItemBankQuestion(ctx context.Context, in *itemBankQuestionPath) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	if err := a.s.DeleteItemBankQuestion(ctx, userID(ctx), in.BankID, in.ID); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

func (a *api) createBankQuiz(ctx context.Context, in *createBankQuizInput) (*materialOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	if err := a.assertWorkspaceEditor(ctx, in.Body.WorkspaceID); err != nil {
		return nil, hErr(err)
	}
	ws, err := a.s.GetWorkspaceShared(ctx, in.Body.WorkspaceID)
	if err != nil {
		return nil, hErr(err)
	}
	res, err := a.s.CreateQuizFromBank(ctx, store.BankQuiz{
		ActorID: userID(ctx), BankID: in.BankID, WorkspaceID: ws.ID, WorkspaceName: ws.Name,
		QuestionIDs: in.Body.QuestionIDs, Title: string(in.Body.Title), GradedQuiz: gradedQuizForm(in.Body.GradedQuiz),
		// Hidden from members until shown (Epo 2026-11-16, every quiz an
		// editor makes).
		Hidden: true,
	})
	if errors.Is(err, materialdoc.ErrInvalid) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err != nil {
		return nil, bankError(err)
	}
	a.gradedQuizMade(ctx, res.AssignmentID)
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), res.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.materialResponse(ctx, res, role, false, false)
}

func (a *api) copyBankQuestionsToQuiz(ctx context.Context, in *copyBankQuestionsInput) (*copyBankQuestionsOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	// The quiz editor's own check (getQuizForEdit).
	if err := a.assertMaterialOwner(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	copies, err := a.s.CopyBankQuestionsToQuiz(ctx, userID(ctx), in.ID, in.Body.BankID, in.Body.QuestionIDs)
	if errors.Is(err, materialdoc.ErrInvalid) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err != nil {
		return nil, bankError(err)
	}
	out := &copyBankQuestionsOutput{}
	out.Body.Questions = copies
	return out, nil
}

// checkBankQuestion validates the question as a quiz holds it, without the
// topics a bank cannot hold, and returns its tags trimmed, without blanks or
// repeats (case-insensitive, first spelling kept). A comma would split the
// Tags filter, so a tag holds none.
func checkBankQuestion(req ItemBankQuestionReq) ([]string, error) {
	delete(req.Question, "topicIds")
	if err := questions.Validate(req.Question, questions.Policy{}); err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	tags := []string{}
	seen := map[string]bool{}
	for _, raw := range req.Tags {
		tag := strings.TrimSpace(string(raw))
		if strings.Contains(tag, ",") {
			return nil, huma.Error422UnprocessableEntity("a tag holds no comma")
		}
		if key := strings.ToLower(tag); tag != "" && !seen[key] {
			seen[key] = true
			tags = append(tags, tag)
		}
	}
	if len(tags) > fieldlimits.BankQuestionTags {
		return nil, huma.Error422UnprocessableEntity("too many tags")
	}
	return tags, nil
}

func bankError(err error) error {
	switch {
	case errors.Is(err, store.ErrTooManyBankQuestions):
		return conflictError("bank_question_limit", err.Error())
	case errors.Is(err, store.ErrTooManyItemBanks):
		return conflictError("item_bank_limit", err.Error())
	case errors.Is(err, store.ErrTooManyItemBankShares):
		return conflictError("item_bank_share_limit", err.Error())
	case errors.Is(err, store.ErrBankQuestionAssets), errors.Is(err, store.ErrDefaultItemBank),
		errors.Is(err, store.ErrSameItemBank), errors.Is(err, store.ErrBankCopyTooLarge):
		return huma.Error422UnprocessableEntity(err.Error())
	}
	return assignmentError(err)
}
