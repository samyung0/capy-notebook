package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/obs"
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

// ItemBankDuplicate is the new bank and the images and films the copy left
// out.
type ItemBankDuplicate struct {
	store.ItemBank
	QuestionIDs   []string             `json:"questionIds" nullable:"false" doc:"The copies' ids, newest first, as the new bank lists them"`
	DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Images and films the copy left out, by the question copied: the caller cannot read them, they are not ready, or one is over the caller's plan cap"`
}

type itemBankDuplicateOutput struct {
	Body ItemBankDuplicate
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
		Count         int                  `json:"count" doc:"Questions copied"`
		QuestionIDs   []string             `json:"questionIds" nullable:"false" doc:"The copies' ids in the target, in the order of questionIds, without a question left out (droppedAssets)"`
		DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Images and films the copy left out, by the question copied; a move refuses instead"`
	}
}

type itemBankListInput struct {
	BankID    string `path:"bankId" maxLength:"64"`
	Q         string `query:"q" maxLength:"200" doc:"Words the question's text or answers hold"`
	Tags      string `query:"tags" maxLength:"2000" doc:"Comma-separated: questions holding any of these tags"`
	Ascending bool   `query:"ascending" doc:"Oldest first; a search ranks by relevance"`
	Limit     int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor    string `query:"cursor" doc:"Opaque cursor from the previous page"`
	// 150 ids of up to 64 characters, comma-separated.
	IDs string `query:"ids" maxLength:"9750" doc:"Comma-separated, at most 150: read these questions of the bank, in this order, with no page; ids the bank does not hold are left out. Other filters, limit and cursor go unused"`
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
	Copied bool   `query:"copied" doc:"The question is a copy of another item's (Add to bank): a film over the caller's per-file plan cap is left out and named (droppedAssets), where a save is refused"`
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

// ItemBankQuestionWrite is the question as saved and the images and films the
// write left out.
type ItemBankQuestionWrite struct {
	store.ItemBankQuestion
	DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Images and films (by file id) the question named that were left out: the caller cannot read them, they are not ready, a cover, an image over the caller's plan cap, or neither"`
}

type itemBankQuestionOutput struct {
	Body ItemBankQuestionWrite
}

// BankQuizReq makes a quiz from picked bank questions (Add quiz's From the
// bank).
type BankQuizReq struct {
	WorkspaceID string `json:"workspaceId" minLength:"1" maxLength:"64" doc:"The workspace the quiz is made in; the caller edits it"`
	// maxItems is fieldlimits.QuizParts: every question holds a part.
	QuestionIDs []string                    `json:"questionIds" nullable:"false" minItems:"1" maxItems:"150" uniqueItems:"true" doc:"Bank questions to copy, in this order"`
	Title       apimodel.MaterialTitle      `json:"title" minLength:"1"`
	GradedQuiz  *apimodel.AssignmentFormReq `json:"gradedQuiz,omitempty" doc:"The New graded quiz dialog's settings (CreateMaterialReq.gradedQuiz): the quiz is made with the graded quiz that owns it (assignmentId)"`
	TopicID     string                      `json:"topicId,omitempty" maxLength:"64" doc:"File the quiz in this topic of the workspace"`
}

// BankQuizMade is the new quiz and the images and films the copies left out.
type BankQuizMade struct {
	apimodel.Material
	QuestionIDs   []string             `json:"questionIds" nullable:"false" doc:"The new quiz's question ids, in the order of questionIds, without a question left out (droppedAssets)"`
	DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Images and films the copies left out, by the bank question copied: not ready, no longer there, or a film over the caller's per-file plan cap"`
}

type bankQuizOutput struct {
	Body BankQuizMade
}

type createBankQuizInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   BankQuizReq
}

// BankQuizCheckReq asks what a quiz of picked bank questions would leave out.
type BankQuizCheckReq struct {
	WorkspaceID string `json:"workspaceId" minLength:"1" maxLength:"64" doc:"The workspace the quiz would be made in; the caller edits it"`
	// maxItems is fieldlimits.QuizParts: every question holds a part.
	QuestionIDs []string `json:"questionIds" nullable:"false" minItems:"1" maxItems:"150" uniqueItems:"true" doc:"The bank questions picked"`
}

type checkBankQuizInput struct {
	BankID string `path:"bankId" maxLength:"64"`
	Body   BankQuizCheckReq
}

type checkBankQuizOutput struct {
	Body struct {
		DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Images and films the copies would leave out, as createBankQuiz answers them; one with a number names a question that cannot be copied"`
	}
}

// BankQuestionsCopyReq copies picked bank questions for a quiz's editor
// (the editor's From the bank).
type BankQuestionsCopyReq struct {
	BankID string `json:"bankId" minLength:"1" maxLength:"64" doc:"A bank the caller reads"`
	// maxItems is fieldlimits.QuizParts: every question holds a part.
	QuestionIDs []string `json:"questionIds" nullable:"false" minItems:"1" maxItems:"150" uniqueItems:"true" doc:"Bank questions to copy, in this order"`
	Insert      bool     `json:"insert,omitempty" doc:"Also add the copies to the end of the quiz, through its live rooms, as an MCP agent's copy does; without it the editor inserts them itself"`
}

type copyBankQuestionsInput struct {
	ID   string `path:"id" maxLength:"64" doc:"The quiz the copies are for"`
	Body BankQuestionsCopyReq
}

type copyBankQuestionsOutput struct {
	Body struct {
		Questions     []map[string]any     `json:"questions" nullable:"false" doc:"The copies in the shared question format, in the order asked: for the editor to insert through the quiz's live rooms, or with insert as added"`
		DroppedAssets []store.DroppedAsset `json:"droppedAssets" nullable:"false" doc:"Images and films the copies left out, by the bank question copied: not ready, no longer there, or a film over the caller's per-file plan cap"`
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
	reg(api, http.MethodPost, "/api/item-banks/{bankId}/quizzes/check", "checkBankQuiz", tag,
		"What a quiz of picked bank questions would leave out; 422 bank_questions_emptied when none could be copied", http.StatusOK, a.checkBankQuiz)
	reg(api, http.MethodPost, "/api/item-banks/{bankId}/quizzes", "createBankQuiz", tag,
		"Copy picked bank questions, images and all, into a new quiz in a workspace the caller edits", http.StatusCreated, a.createBankQuiz)
	reg(api, http.MethodPost, "/api/quizzes/{id}/bank-questions", "copyBankQuestionsToQuiz", tag,
		"Copy picked bank questions, images and all, for a quiz the caller edits; the editor inserts the copies itself, or with insert they are added to its end", http.StatusOK, a.copyBankQuestionsToQuiz)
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

func (a *api) duplicateItemBank(ctx context.Context, in *duplicateItemBankInput) (*itemBankDuplicateOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	bank, err := a.s.DuplicateItemBank(ctx, userID(ctx), in.BankID, strings.TrimSpace(string(in.Body.Name)))
	if err != nil {
		return nil, bankError(err)
	}
	a.copyCloneThumbnails(ctx, bank.Thumbnails)
	dropped, copies := bank.Dropped, bank.Copies
	made, err := a.bankOutput(ctx, bank)
	if err != nil {
		return nil, err
	}
	if copies == nil {
		copies = []string{}
	}
	return &itemBankDuplicateOutput{Body: ItemBankDuplicate{ItemBank: made.Body, QuestionIDs: copies, DroppedAssets: droppedList(dropped)}}, nil
}

// droppedList is a dropped list for a body, never null.
func droppedList(dropped []store.DroppedAsset) []store.DroppedAsset {
	if dropped == nil {
		return []store.DroppedAsset{}
	}
	return dropped
}

func (a *api) copyItemBankQuestions(ctx context.Context, in *copyItemBankQuestionsInput) (*copyItemBankQuestionsOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	ids, copied, err := a.s.CopyItemBankQuestions(ctx, userID(ctx), in.BankID, in.Body.TargetBankID, in.Body.QuestionIDs, in.Body.Move)
	if err != nil {
		return nil, bankError(err)
	}
	a.copyCloneThumbnails(ctx, copied.Thumbnails)
	out := &copyItemBankQuestionsOutput{}
	out.Body.Count = len(ids)
	out.Body.QuestionIDs = ids
	out.Body.DroppedAssets = droppedList(copied.Dropped)
	return out, nil
}

func (a *api) listItemBankQuestions(ctx context.Context, in *itemBankListInput) (*itemBankListOutput, error) {
	filter := store.ItemBankFilter{
		Query: in.Q, Tags: commaValues(in.Tags), Ascending: in.Ascending, Limit: in.Limit, Cursor: in.Cursor,
	}
	if in.IDs != "" {
		filter.IDs = commaValues(in.IDs)
	}
	page, err := a.s.ListItemBankQuestions(ctx, userID(ctx), in.BankID, filter)
	if errors.Is(err, store.ErrTooManyBankQuestionIDs) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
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
	create := a.s.CreateItemBankQuestion
	if in.Copied {
		create = a.s.AddToItemBank
	}
	item, err := create(ctx, userID(ctx), in.BankID, in.Body.Question, tags)
	if err != nil {
		return nil, bankError(err)
	}
	a.copyCloneThumbnails(ctx, item.Thumbnails)
	return &itemBankQuestionOutput{Body: ItemBankQuestionWrite{ItemBankQuestion: item, DroppedAssets: droppedList(item.Dropped)}}, nil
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
	a.copyCloneThumbnails(ctx, item.Thumbnails)
	return &itemBankQuestionOutput{Body: ItemBankQuestionWrite{ItemBankQuestion: item, DroppedAssets: droppedList(item.Dropped)}}, nil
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

func (a *api) createBankQuiz(ctx context.Context, in *createBankQuizInput) (*bankQuizOutput, error) {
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
	var topic *string
	if in.Body.TopicID != "" {
		ok, err := a.s.TopicInWorkspace(ctx, in.Body.TopicID, ws.ID)
		if err != nil {
			return nil, hErr(err)
		}
		if !ok {
			return nil, huma.Error422UnprocessableEntity("topicId is not a topic of this workspace")
		}
		topic = &in.Body.TopicID
	}
	res, copied, err := a.s.CreateQuizFromBank(ctx, store.BankQuiz{
		ActorID: userID(ctx), BankID: in.BankID, WorkspaceID: ws.ID, WorkspaceName: ws.Name,
		QuestionIDs: in.Body.QuestionIDs, Title: string(in.Body.Title), GradedQuiz: gradedQuizForm(in.Body.GradedQuiz),
		// Hidden from members until shown (Epo 2026-11-16, every quiz an
		// editor makes).
		Hidden: true, TopicID: topic,
	})
	if errors.Is(err, materialdoc.ErrInvalid) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err != nil {
		return nil, bankError(err)
	}
	a.copyCloneThumbnails(ctx, copied.Thumbnails)
	a.gradedQuizMade(ctx, res.AssignmentID)
	role, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), res.ID)
	if err != nil {
		return nil, hErr(err)
	}
	ids, err := quizQuestionIDs(res.Content)
	if err != nil {
		return nil, hErr(err)
	}
	made, err := a.materialResponse(ctx, res, role, false, false)
	if err != nil {
		return nil, err
	}
	return &bankQuizOutput{Body: BankQuizMade{Material: made.Body, QuestionIDs: ids, DroppedAssets: droppedList(copied.Dropped)}}, nil
}

func (a *api) checkBankQuiz(ctx context.Context, in *checkBankQuizInput) (*checkBankQuizOutput, error) {
	if err := a.assertWorkspaceEditor(ctx, in.Body.WorkspaceID); err != nil {
		return nil, hErr(err)
	}
	dropped, err := a.s.CheckBankQuiz(ctx, userID(ctx), in.BankID, in.Body.WorkspaceID, in.Body.QuestionIDs)
	if errors.Is(err, materialdoc.ErrInvalid) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err != nil {
		return nil, bankError(err)
	}
	out := &checkBankQuizOutput{}
	out.Body.DroppedAssets = droppedList(dropped)
	return out, nil
}

// quizQuestionIDs lists a quiz document's question ids, in order.
func quizQuestionIDs(content string) ([]string, error) {
	raw, _, err := materialdoc.ExtractQuiz(content)
	if err != nil {
		return nil, err
	}
	var held []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &held); err != nil {
		return nil, err
	}
	ids := make([]string, len(held))
	for i, q := range held {
		ids[i] = q.ID
	}
	return ids, nil
}

func (a *api) copyBankQuestionsToQuiz(ctx context.Context, in *copyBankQuestionsInput) (*copyBankQuestionsOutput, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	// The quiz editor's own check (getQuizForEdit).
	if err := a.assertMaterialOwner(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	var quiz store.Material
	if in.Body.Insert {
		// The quiz owner's account, as for any content edit, before any image
		// is copied and charged.
		var err error
		if quiz, err = a.s.GetMaterial(ctx, in.ID); err != nil {
			return nil, hErr(err)
		}
		if err := a.editErr(ctx, quiz.OwnerUserID); err != nil {
			return nil, hErr(store.HideOtherAccountLock(err, userID(ctx)))
		}
		if err := a.s.StorageFullErr(ctx, quiz.OwnerUserID); err != nil {
			return nil, hErr(err)
		}
	}
	copies, err := a.s.CopyBankQuestionsToQuiz(ctx, userID(ctx), in.ID, in.Body.BankID, in.Body.QuestionIDs)
	if errors.Is(err, materialdoc.ErrInvalid) {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err != nil {
		return nil, bankError(err)
	}
	a.copyCloneThumbnails(ctx, copies.Thumbnails)
	if in.Body.Insert {
		if err := a.insertBankCopies(ctx, quiz, copies); err != nil {
			return nil, err
		}
	}
	out := &copyBankQuestionsOutput{}
	out.Body.Questions = copies.Questions
	out.Body.DroppedAssets = droppedList(copies.Dropped)
	return out, nil
}

// insertBankCopies adds the copies, in order, after the quiz's last stored
// question through the document authority, as the chat's edits are written
// (a room puts an insert with no anchor first). When the authority refuses
// (the quiz past its bounds), the copies' images and films are deleted at once,
// since nothing names them, rather than left charged until the trash sweep or
// listed in the workspace's files.
func (a *api) insertBankCopies(ctx context.Context, quiz store.Material, copies store.BankQuizCopies) error {
	// Nothing names the copies this request made until the edit lands,
	// so an edit refused, or one never sent, deletes them at once.
	discard := func(err error) error {
		for _, assetID := range copies.AssetIDs {
			if derr := a.s.DeleteEditorAsset(ctx, userID(ctx), assetID); derr != nil {
				obs.Log(ctx).Warn("bank copy image left after a refused insert", "asset_id", assetID, "error", derr)
			}
		}
		if derr := a.s.DiscardFilmCopies(ctx, userID(ctx), copies.FilmIDs); derr != nil {
			obs.Log(ctx).Warn("bank copy films left after a refused insert", "file_ids", copies.FilmIDs, "error", derr)
		}
		return err
	}
	commands, err := bankAppendCommands(quiz.Content, copies.Questions)
	if err != nil {
		return discard(hErr(err))
	}
	normalized, err := normalizeMaterialCommands("quiz", commands, nil)
	if err != nil {
		return discard(documentHTTPError(err))
	}
	hash, err := store.RequestHash(map[string]any{"target": quiz.ID, "commands": normalized})
	if err != nil {
		return discard(hErr(err))
	}
	_, err = a.s.EditDocument(ctx, userID(ctx), store.DocumentTarget{Kind: agenttools.KindMaterial, ID: quiz.ID}, normalized, nil,
		store.DocumentOperation{ID: "bank_insert_" + rand.Text(), RequestHash: hash, ToolVersion: 1})
	// Any other failure may have landed the edit, so its copies stay for the
	// quiz's next save to keep or trash.
	if refusal := (*store.EditRefusal)(nil); errors.As(err, &refusal) {
		return discard(documentHTTPError(err))
	}
	return documentHTTPError(err)
}

// checkBankQuestion validates the question as a quiz holds it, a calculated
// template included and its part held to the template's first example as
// agents' quiz writes are (Epo 2026-12-21, "Bank template check"), without
// the topics a bank cannot hold, and returns its tags trimmed, without blanks or repeats (case-insensitive, first
// spelling kept). A comma would split the Tags filter, so a tag holds none.
func checkBankQuestion(req ItemBankQuestionReq) ([]string, error) {
	delete(req.Question, "topicIds")
	if err := questions.Validate(req.Question, questions.Policy{}); err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	if err := questions.CheckCalculatedParts(req.Question); err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	raw := make([]string, len(req.Tags))
	for i, tag := range req.Tags {
		raw[i] = string(tag)
	}
	tags, err := store.CleanBankTags(raw)
	if err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	return tags, nil
}

func bankError(err error) error {
	var emptied *store.EmptiedQuestionsError
	switch {
	case errors.As(err, &emptied):
		return &huma.ErrorModel{
			Status: http.StatusUnprocessableEntity,
			Title:  http.StatusText(http.StatusUnprocessableEntity),
			Detail: "nothing was copied: " + err.Error(),
			Errors: []*huma.ErrorDetail{{
				Message: "bank_questions_emptied",
				Value:   map[string]any{"droppedAssets": emptied.Dropped},
			}},
		}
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
