package apimodel

import (
	"encoding/json"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

/* ------------------------------------------------------------------ requests */

// UpdateMeReq is the body for PATCH /api/me. Name is the display name the user
// typed; the handler trims it and refuses an empty result.
type UpdateMeReq struct {
	Name         UserName `json:"name" minLength:"1" doc:"Display name"`
	AvatarIconID *IconID  `json:"avatarIconId,omitempty" doc:"Curated icon ID; empty restores the current Clerk photo; omitted preserves the selection"`
}

// CloneFileReq is the body for POST /api/files/{id}/clone: a file is copied
// into a workspace the caller edits, optionally into one of its topics or a
// topic by name (created when missing).
type CloneFileReq struct {
	WorkspaceID string    `json:"workspaceId,omitempty" doc:"Omitted for a standalone copy"`
	TopicID     string    `json:"topicId,omitempty" doc:"A topic of the workspace; exclusive with topicName"`
	TopicName   TopicName `json:"topicName,omitempty" doc:"A topic of this name (any case), created when missing"`
	Name        FileName  `json:"name" minLength:"1" doc:"The copy's name"`
}

// MoveFilesReq is the body for POST /api/files/move: files put into a
// workspace (Epo 2026-10-27).
type MoveFilesReq struct {
	FileIDs     []string  `json:"fileIds" minItems:"1" maxItems:"20"`
	WorkspaceID string    `json:"workspaceId" minLength:"1"`
	TopicID     string    `json:"topicId,omitempty" doc:"A topic of the workspace; exclusive with topicName"`
	TopicName   TopicName `json:"topicName,omitempty" doc:"A topic of this name (any case), created when missing"`
}

// CreateBlankFileReq is the body for POST /api/workspaces/{id}/files/blank
// and POST /api/files/blank (no workspace, no topic): a blank Word or Excel
// file from the Office engine's starter, named without its extension.
type CreateBlankFileReq struct {
	Format  string   `json:"format" enum:"docx,xlsx"`
	Name    FileName `json:"name" minLength:"1" doc:"The file's name without its extension"`
	TopicID string   `json:"topicId,omitempty" doc:"A topic of the workspace"`
}

// CloneMaterialReq is the body for POST /api/materials/{id}/clone: like
// CloneFileReq, but without a workspace the copy is a private standalone item.
type CloneMaterialReq struct {
	WorkspaceID string        `json:"workspaceId,omitempty" doc:"Omitted for a standalone copy"`
	TopicID     string        `json:"topicId,omitempty" doc:"A topic of the workspace; exclusive with topicName"`
	TopicName   TopicName     `json:"topicName,omitempty" doc:"A topic of this name (any case), created when missing"`
	Title       MaterialTitle `json:"title" minLength:"1" doc:"The copy's title, unique in its workspace"`
}

// CreateWorkspaceReq is the body for POST /api/workspaces and for
// POST /api/workspaces/{id}/clone, whose copy takes these values. New workspaces are
// always private; visibility is configured later through the sharing endpoint.
type CreateWorkspaceReq struct {
	IconAsset   string                `json:"iconAsset,omitempty" maxLength:"64" doc:"Only on clone, the source workspace's uploaded icon to copy"`
	Description *WorkspaceDescription `json:"description,omitempty" doc:"Optional workspace description"`
	IconID      *IconID               `json:"iconId,omitempty" minLength:"1"`
	Name        WorkspaceName         `json:"name" minLength:"1" doc:"Workspace name"`
	Kind        store.WorkspaceKind   `json:"kind,omitempty" doc:"What it is used for, personal when omitted. A clone ignores it: an owner's or editor's keeps the source's, anyone else's is personal"`
	// maxItems is fieldlimits.WorkspaceTags.
	Tags  []TagInput   `json:"tags,omitempty" maxItems:"5" doc:"Tags; at most 5; reuse existing by id or create new by value"`
	Cover *cover.Cover `json:"cover,omitempty" doc:"The card's cover art"`
}

func (r CreateWorkspaceReq) ToWorkspaceCreate() store.WorkspaceCreate {
	return store.WorkspaceCreate{
		Name: string(r.Name), Tags: ToTagRefs(r.Tags),
		IconAsset: r.IconAsset, IconID: Str(r.IconID), Description: Str(r.Description), Cover: r.Cover, Kind: r.Kind,
	}
}

// UpdateWorkspaceReq updates general workspace settings only.
type UpdateWorkspaceReq struct {
	IconAsset   *string               `json:"iconAsset,omitempty" maxLength:"64" doc:"A workspace cover upload for the icon. Empty restores the catalog icon."`
	AutoProcess *bool                 `json:"autoProcess,omitempty"`
	Description *WorkspaceDescription `json:"description,omitempty" doc:"Optional workspace description; empty clears it"`
	Name        *WorkspaceName        `json:"name,omitempty" minLength:"1"`
	IconID      *IconID               `json:"iconId,omitempty" minLength:"1"`
	Tags        *[]TagInput           `json:"tags,omitempty" maxItems:"5" doc:"Tags; at most 5"`
	CoverPatch
}

// UpdateWorkspaceSharingReq updates visibility and nonmember permissions.
type UpdateWorkspaceSharingReq struct {
	Privacy   *store.Privacy   `json:"privacy,omitempty"`
	ShareRole *store.ShareRole `json:"shareRole,omitempty"`
}

type AddTopicReq struct {
	Name        TopicName        `json:"name" minLength:"1" doc:"Topic name"`
	Description TopicDescription `json:"description,omitempty" doc:"One optional line on what the topic covers"`
}

type UpdateTopicReq struct {
	Name        *TopicName        `json:"name,omitempty" minLength:"1"`
	Description *TopicDescription `json:"description,omitempty" doc:"One line on what the topic covers; empty clears it"`
	Order       *int              `json:"order,omitempty"`
}

type ReorderTopicsReq struct {
	IDs []string `json:"ids" minItems:"1" doc:"Topic ids in the desired order"`
}

type ContentOrderItem struct {
	ID   string `json:"id" minLength:"1"`
	Type string `json:"type" enum:"file,material"`
}

type ReorderContentReq struct {
	TopicID *string            `json:"topicId" doc:"Destination topic; null means the unfiled bucket"`
	Items   []ContentOrderItem `json:"items" minItems:"1" doc:"Destination content in the desired mixed order"`
}

// UpdateFileReq is the (partial) body for PATCH /api/files/{id} — rename and/or
// move to a topic.
type UpdateFileReq struct {
	FilmDisplay *store.FilmDisplay `json:"filmDisplay,omitempty"`
	Name        *FileName          `json:"name,omitempty" minLength:"1"`
	TopicID     *string            `json:"topicId,omitempty"`
}

// TrashActionReq identifies one restore of one trash episode. The request id
// is the browser's idempotency key for this click; a repeat returns the same
// receipt instead of acting twice.
type TrashActionReq struct {
	EpisodeID string `json:"episodeId" minLength:"1" doc:"Trash episode returned by the trash listing"`
	RequestID string `json:"requestId" minLength:"1" maxLength:"64" doc:"Client-generated idempotency key for this action"`
}

// UndoEditReq carries the browser's idempotency key for one Undo click and,
// for an edit step, the Undo payload the browser kept (a created file's step
// needs none).
type UndoEditReq struct {
	RequestID string             `json:"requestId" minLength:"1" maxLength:"64" doc:"Client-generated idempotency key for this action"`
	Payload   *store.UndoPayload `json:"payload,omitempty" doc:"The step's Undo payload as the server sent it"`
}

// CreateMaterialReq is the body for POST /api/workspaces/{id}/materials.
type CreateMaterialReq struct {
	Kind           store.MaterialKind    `json:"kind" doc:"Material kind"`
	Title          MaterialTitle         `json:"title,omitempty"`
	Content        *materialdoc.Envelope `json:"content,omitempty" doc:"Versioned Plate document"`
	ScopeTopics    []string              `json:"scopeTopics,omitempty"`
	ScopeFileNames []string              `json:"scopeFileNames,omitempty"`
	GradedQuiz     *AssignmentFormReq    `json:"gradedQuiz,omitempty" doc:"The New graded quiz dialog's settings: a quiz is made with the graded quiz that owns it, in one write (marked, no quizId)"`
}

// CreateEmbeddedMaterialReq is the body for POST /api/materials/{id}/embedded:
// a quiz or flashcard set authored inside the note {id}. The note title gives
// the default title; the caller inserts the returned id as a reference block.
type CreateEmbeddedMaterialReq struct {
	Kind store.MaterialKind `json:"kind" enum:"quiz,flashcards"`
	// SourceID copies a quiz or set the caller may open into the note
	// instead of making a new one from Questions or Cards (Epo 2026-11-27).
	SourceID  string           `json:"sourceId,omitempty" maxLength:"64" doc:"A quiz or flashcard set of the caller's to copy into the note"`
	Questions []map[string]any `json:"questions,omitempty"`
	Cards     []CardContent    `json:"cards,omitempty"`
}

// CardContent is one authored flashcard face pair.
type CardContent struct {
	Front string `json:"front"`
	Back  string `json:"back"`
}

// UpdateMaterialReq is the (partial) body for PATCH /api/materials/{id}/metadata.
//
// TopicID files the material under a topic (membership): omit to leave it
// unchanged, send an empty string to unfile it, or a topic id to file it. The
// empty-string sentinel is needed because JSON null is indistinguishable from
// an omitted field with a single pointer.
type UpdateMaterialReq struct {
	Description    *MaterialDescription `json:"description,omitempty" doc:"Shown on Explore and shared pages. Empty clears it."`
	NoteFont       *store.NoteFont      `json:"noteFont,omitempty"`
	Title          *MaterialTitle       `json:"title,omitempty" minLength:"1"`
	TopicID        *string              `json:"topicId,omitempty" doc:"Topic to file under; empty string unfiles; omit to leave unchanged"`
	ScopeTopics    *[]string            `json:"scopeTopics,omitempty"`
	ScopeFileNames *[]string            `json:"scopeFileNames,omitempty"`
	// A note's, quiz's or set's banner (Epo 2026-12-08).
	CoverPatch
	// Tags shown on Explore and the public page; they play no part in study.
	Tags *[]TagInput `json:"tags,omitempty" maxItems:"5" doc:"Tags; at most 5; reuse existing by id or create new by value"`
}

type UpdateStandaloneSharingReq struct {
	Privacy store.Privacy `json:"privacy" doc:"Visibility for a standalone material"`
}

type CreateWorkspaceInviteReq struct {
	Identifier Email                `json:"identifier" minLength:"1" doc:"Exact user ID or email address"`
	Role       store.AssignableRole `json:"role"`
}

type UpdateWorkspaceMemberReq struct {
	Role store.AssignableRole `json:"role"`
}

// TransferWorkspaceReq hands a workspace to another member. The recipient must
// already be a member.
type TransferWorkspaceReq struct {
	RecipientID string `json:"recipientId" minLength:"1"`
}

// Comments are plain fields (Epo 2026-10-24): a discussion holds its block
// id, anchor range and quote, each comment its plain text; the store refuses
// whitespace-only text and control characters but newline and tab.
type CreateDiscussionReq struct {
	BlockID       *string     `json:"blockId,omitempty" minLength:"1" maxLength:"128"`
	AnchorStart   []byte      `json:"anchorStart,omitempty" maxLength:"4096"`
	AnchorEnd     []byte      `json:"anchorEnd,omitempty" maxLength:"4096"`
	AnchorVersion int         `json:"anchorVersion" minimum:"1"`
	AnchorQuote   string      `json:"anchorQuote,omitempty" maxLength:"1000"`
	Text          CommentText `json:"text" minLength:"1"`
}

type CreateCommentReq struct {
	Text CommentText `json:"text" minLength:"1"`
}

type UpdateCommentReq struct {
	Text CommentText `json:"text" minLength:"1"`
}

type CreateQuizReq struct {
	Name        MaterialTitle    `json:"name,omitempty"`
	WorkspaceID string           `json:"workspaceId,omitempty"`
	Topics      []string         `json:"topics,omitempty"`
	Questions   []map[string]any `json:"questions,omitempty"`
	Privacy     store.Privacy    `json:"privacy,omitempty"`
}

type UpdateQuizMetadataReq struct {
	Name   *MaterialTitle `json:"name,omitempty" minLength:"1"`
	Topics *[]string      `json:"topics,omitempty"`
	CoverPatch
}

// CoverPatch changes an item's cover art in its details patch: cover sets it
// (an image cover names an upload of this item's cover-uploads route),
// clearCover removes it.
type CoverPatch struct {
	Cover      *cover.Cover `json:"cover,omitempty" doc:"Replaces the card's cover art"`
	ClearCover *bool        `json:"clearCover,omitempty" doc:"true removes the cover; refused together with cover"`
}

// Check refuses a cover with clearCover and a cover that is not valid art.
func (p CoverPatch) Check() (*cover.Cover, bool, error) {
	clear := p.ClearCover != nil && *p.ClearCover
	if p.Cover == nil {
		return nil, clear, nil
	}
	if clear {
		return nil, false, huma.Error422UnprocessableEntity("send cover or clearCover, not both")
	}
	if err := p.Cover.Check(); err != nil {
		return nil, false, huma.Error422UnprocessableEntity(err.Error())
	}
	return p.Cover, false, nil
}

// Answers maps part ids to a learner's answers; questions.ScorePart documents
// each answer type's shape. The server grades them against the stored key.
type Answers = map[string]any

// CheckQuizQuestionReq checks one question of a quiz attempt.
type CheckQuizQuestionReq struct {
	QuestionID string     `json:"questionId" minLength:"1" maxLength:"128"`
	Answers    Answers    `json:"answers" nullable:"false" doc:"The learner's answers to the question's parts, by part id"`
	AttemptID  string     `json:"attemptId,omitempty" maxLength:"64" doc:"The attempt the browser continues; empty or unknown starts a new one, whose id the response carries"`
	StartedAt  *time.Time `json:"startedAt,omitempty" doc:"When the learner began the attempt, for the minutes taken"`
	KeySeen    bool       `json:"keySeen,omitempty" doc:"The learner showed this question's answer on this page before checking it"`
}

// FlashcardAttemptRef is the flashcard attempt a card's rating belongs to.
type FlashcardAttemptRef struct {
	ID        string    `json:"id" format:"uuid" doc:"Minted by the browser when studying the set begins"`
	StartedAt time.Time `json:"startedAt"`
}

// GradeAnonymousQuizReq checks one question on a shared page.
type GradeAnonymousQuizReq struct {
	QuestionID string  `json:"questionId" minLength:"1" maxLength:"128"`
	Answers    Answers `json:"answers" nullable:"false" doc:"The learner's answers to the question's parts, by part id"`
}

// CheckReviewItemReq checks one question of a review session.
type CheckReviewItemReq struct {
	MaterialID string            `json:"materialId" minLength:"1"`
	ItemID     string            `json:"itemId" minLength:"1"`
	Answers    Answers           `json:"answers" nullable:"false" doc:"The learner's answers by part id"`
	Session    *ReviewSessionRef `json:"session,omitempty" doc:"The review session the answer belongs to; the first answer records it"`
}

// ReviewSessionRef is the session an answer belongs to: what it drew from and
// every item it served, written with its first answer.
type ReviewSessionRef struct {
	ID          string `json:"id" format:"uuid" doc:"Minted by the browser when the session starts"`
	WorkspaceID string `json:"workspaceId" minLength:"1"`
	store.ReviewSessionInfo
	Items []store.SessionItem `json:"items" minItems:"1" maxItems:"50" nullable:"false"`
}

// CheckBankQuestionReq checks one bank question.
type CheckBankQuestionReq struct {
	Answers Answers `json:"answers" nullable:"false" doc:"The learner's answers by part id"`
}

type CreateFlashcardSetReq struct {
	Name        MaterialTitle   `json:"name,omitempty"`
	Color       store.UserColor `json:"color,omitempty" default:"green"`
	WorkspaceID string          `json:"workspaceId,omitempty"`
}

// GenerateReq is the body for POST /api/workspaces/{id}/generate.
// kind is required; levels is optional. count is required for a quiz or a
// flashcard set (the panel's More or Less) and never read from the study
// preferences. detail, diagramType, and types have explicit defaults so
// OpenAPI/orval capture them; the handler does not invent values after the gate.
type GenerateReq struct {
	Count   int                          `json:"count" minimum:"1" maximum:"50"`
	Levels  []store.CognitiveLevel       `json:"levels,omitempty" nullable:"false"`
	Types   []store.GenerateQuestionType `json:"types,omitempty" minItems:"1" default:"[\"mcq\"]" nullable:"false"`
	Topics  []string                     `json:"topics,omitempty" nullable:"false"`
	FileIds []string                     `json:"fileIds,omitempty" maxItems:"5" nullable:"false"` // fieldlimits.GenerateFiles
	Title   MaterialTitle                `json:"title" minLength:"1"`
	Mix     bool                         `json:"mix,omitempty" doc:"Add the caller's answered questions to the new ones"`
	// Instructions are the user's own words to the model (Epo 2026-11-21).
	Instructions GenerateInstructions `json:"instructions,omitempty" doc:"Optional instructions for the quiz, sent to the model as the user's own words"`
	GradedQuiz   *AssignmentFormReq   `json:"gradedQuiz,omitempty" doc:"The New graded quiz dialog's settings (CreateMaterialReq.gradedQuiz), checked before the run starts; only an editor makes one. The response then holds assignmentId"`
}

// CreateExtractionReq starts a Make a quiz run (todo-study-tracking.md §8): the
// question files and any answer files. The handler holds the run to
// fieldlimits.ExtractionPaperFiles and ExtractionAnswerFiles files and
// fieldlimits.ExtractionPages picked pages in all.
type CreateExtractionReq struct {
	Title   MaterialTitle    `json:"title" minLength:"1"`
	Paper   []ExtractionFile `json:"paper" minItems:"1" nullable:"false"`
	Answers []ExtractionFile `json:"answers,omitempty" nullable:"false"`
	// Hidden starts the quiz hidden from members: the dialog's switch (Epo 2026-11-11).
	Hidden bool `json:"hidden"`
	// GradedQuiz: started in the New graded quiz dialog (CreateMaterialReq.GradedQuiz).
	GradedQuiz *AssignmentFormReq `json:"gradedQuiz,omitempty" doc:"The New graded quiz dialog's settings, checked before the run starts: the run's quiz is made with the graded quiz that owns it (Extraction.assignmentId)"`
}

// ConfirmExtractionReq says how many of the questions a paused run found to make, from
// the first.
type ConfirmExtractionReq struct {
	Questions int `json:"questions" minimum:"1"`
}

// ExtractionFile is one file of a run and the pages picked in it, counted from 1; an
// image is page 1, and a text file goes whole with none. The browser draws a PDF's, Word
// file's or PowerPoint file's pages (Epo 2026-11-05) and sends each picked page here as a
// base64 JPEG, in Pages' order; for a PDF, Layers says what each is.
type ExtractionFile struct {
	FileID string   `json:"fileId" minLength:"1"`
	Pages  []int    `json:"pages,omitempty" nullable:"false"`
	Images []string `json:"images,omitempty" nullable:"false"`
	Layers []string `json:"layers,omitempty" nullable:"false" enum:"born_digital,scan,blank" doc:"What each of a PDF's pages is, in the order of pages: a typed page's indexed text is read with its image"`
}

// CreateSourceUploadReq is a streamed source upload's metadata part (see
// uploadSource); the schema bounds are checked there. Empty kind and parseMode
// are inferred from name, then validated. That inference is not a product default.
type CreateSourceUploadReq struct {
	FilmDisplay *store.FilmDisplay `json:"filmDisplay,omitempty"`
	Name        FileName           `json:"name" minLength:"1"`
	Kind        string             `json:"kind,omitempty"`
	TopicID     *string            `json:"topicId,omitempty"`
	TopicName   TopicName          `json:"topicName,omitempty"`
	ParseMode   string             `json:"parseMode,omitempty"`
	SizeBytes   int64              `json:"sizeBytes"`
	ContentType string             `json:"contentType,omitempty"`
	// EstimatedCreditMicros is the browser's page/duration estimate at the
	// upload policy rates. It only gates admission headroom; the parser
	// receipt bills the measured pages.
	EstimatedCreditMicros int64 `json:"estimatedCreditMicros,omitempty" minimum:"0"`
	// PageCount is the browser's page count for a fast-parse document; a
	// count past the upload policy's maxPages is refused.
	PageCount int `json:"pageCount,omitempty" minimum:"0"`
	// DurationSeconds is the browser's reading of an audio file's length,
	// required for audio; a duration past the upload policy's
	// audioMaxDurationSeconds is refused.
	DurationSeconds int `json:"durationSeconds,omitempty" minimum:"0"`
	// BatchID names the upload (one AddSourceDialog submission) this file
	// belongs to; its notification fires once BatchTotal files settle.
	BatchID    string `json:"batchId" minLength:"1" maxLength:"64" pattern:"^[A-Za-z0-9_-]+$"`
	BatchTotal int    `json:"batchTotal" minimum:"1" maximum:"10000"`
	// Hidden is the upload dialog's "Who can see it" (Epo 2026-11-04, V1);
	// the Make a quiz dialog's uploads always send it.
	Hidden bool `json:"hidden,omitempty" doc:"The file starts hidden from members: only the workspace's owners and editors see it. A file outside a workspace has no members, so it is refused there"`
	// AttemptID hands the file in as part of the caller's running paper
	// attempt (Epo 2026-11-08): uploaded with no workspace, it saves past the
	// storage limit, and running out of credits never refuses it.
	AttemptID string `json:"attemptId,omitempty" maxLength:"64"`
	// HandInID adds the file to the caller's hand-in on that unmarked
	// assignment (S3): stored, never parsed, in no workspace.
	HandInID string `json:"handInId,omitempty" maxLength:"64"`
	// ClientUploadID is the browser's id for the file, built from its
	// destination, name, size and last-modified time (Epo 2026-12-02): adding
	// the same file again returns its upload (store.ReuseClientUpload).
	ClientUploadID string `json:"clientUploadId,omitempty" pattern:"^[A-Za-z0-9_-]{16,128}$"`
}

// ImportSourcesReq pulls files from a connected Drive/OneDrive account.
type ImportSourcesReq struct {
	Provider  string    `json:"provider" enum:"google,microsoft"`
	FileIds   []string  `json:"fileIds" minItems:"1" maxItems:"20" nullable:"false"`
	DriveIds  []string  `json:"driveIds,omitempty" nullable:"false"`
	TopicID   *string   `json:"topicId,omitempty"`
	TopicName TopicName `json:"topicName,omitempty"`
	ParseMode string    `json:"parseMode,omitempty" enum:"fast,none"`
	RequestID string    `json:"requestId,omitempty" maxLength:"128"`
	// BatchID names the import submission; BatchTotal is its picked items.
	// Each request then counts its own files in the batch.
	BatchID    string `json:"batchId" minLength:"1" maxLength:"64" pattern:"^[A-Za-z0-9_-]+$"`
	BatchTotal int    `json:"batchTotal" minimum:"1" maximum:"10000"`
	// Hidden, as for an upload.
	Hidden bool `json:"hidden,omitempty" doc:"The file starts hidden from members: only the workspace's owners and editors see it. A file outside a workspace has no members, so it is refused there"`
}

type SourceImportAccepted struct {
	JobID    string `json:"jobId"`
	UploadID string `json:"uploadId"`
	Name     string `json:"name"`
}

type SourceImportRejected struct {
	FileID string `json:"fileId"`
	Code   string `json:"code"`
}

type ImportSourcesAccepted struct {
	Jobs     []SourceImportAccepted `json:"jobs" nullable:"false"`
	Rejected []SourceImportRejected `json:"rejected" nullable:"false"`
}

type SourceImportStatus struct {
	JobID     string  `json:"jobId"`
	Status    string  `json:"status" enum:"pending,running,succeeded,failed,cancelled"`
	Name      string  `json:"name"`
	FileID    *string `json:"fileId,omitempty"`
	ErrorCode string  `json:"errorCode,omitempty"`
	// RemovedPictures counts the EMF and WMF pictures removed from an
	// imported Office file (Epo 2026-10-24).
	RemovedPictures int `json:"removedPictures"`
}

// UpdateFlashcardSetReq changes relational metadata only.
type UpdateFlashcardSetReq struct {
	Name  *MaterialTitle   `json:"name,omitempty" minLength:"1"`
	Color *store.UserColor `json:"color,omitempty"`
	CoverPatch
}

type CreateEventReq struct {
	Title    EventTitle     `json:"title" minLength:"1"`
	Start    time.Time      `json:"start"`
	End      time.Time      `json:"end"`
	LabelIDs []string       `json:"labelIds,omitempty"`
	Location *EventLocation `json:"location,omitempty"`
	Note     *string        `json:"note,omitempty" maxLength:"2000"`
}

type UpdateEventReq struct {
	Title    *EventTitle    `json:"title,omitempty" minLength:"1"`
	Start    *time.Time     `json:"start,omitempty"`
	End      *time.Time     `json:"end,omitempty"`
	LabelIDs *[]string      `json:"labelIds,omitempty"`
	Location *EventLocation `json:"location,omitempty"`
	Note     *string        `json:"note,omitempty" maxLength:"2000"`
}

type UpdateLabelReq struct {
	Name  *LabelName       `json:"name,omitempty" minLength:"1"`
	Color *store.UserColor `json:"color,omitempty"`
}

type UpdateTaskReq struct {
	Title *TaskTitle `json:"title,omitempty" minLength:"1"`
	Meta  *string    `json:"meta,omitempty" maxLength:"500"`
	Done  *bool      `json:"done,omitempty"`
}

type CreateConversationReq struct {
	Title ConversationTitle `json:"title,omitempty" doc:"Optional thread title"`
}

type UpdateConversationReq struct {
	Title    *ConversationTitle `json:"title,omitempty" minLength:"1"`
	Pinned   *bool              `json:"pinned,omitempty"`
	Archived *bool              `json:"archived,omitempty" doc:"true archives and unpins; false puts the thread back in the list"`
}

type BillingCheckoutReq struct {
	PlanTier string `json:"planTier" enum:"pro"`
}

// TopUpReq buys credits at $1 per 1,000; the amount is in US cents.
type TopUpReq struct {
	AmountCents int64 `json:"amountCents" minimum:"800" maximum:"10000"`
}

// AutoReloadReq saves auto-reload: reload amountCents when credits reach
// thresholdCredits.
type AutoReloadReq struct {
	Enabled          bool  `json:"enabled"`
	AmountCents      int64 `json:"amountCents" minimum:"800" maximum:"10000"`
	ThresholdCredits int64 `json:"thresholdCredits" minimum:"0" maximum:"1000000"`
}

// SpendingLimitReq sets the monthly spending limit in US cents; 0 removes it.
type SpendingLimitReq struct {
	LimitCents int64 `json:"limitCents" minimum:"0" maximum:"100000000"`
}

/* --------------------------------------------------------- small responses */

// URLResp is returned by billing checkout/portal (a redirect target).
type URLResp struct {
	URL string `json:"url"`
}

// AutoReloadResp says whether a reload is armed after the save. Turning
// auto-reload on never arms one, so false after a failed reload means it
// waits for a top-up.
type AutoReloadResp struct {
	Armed bool `json:"armed"`
}

// AccessTokenResp is returned by the Google picker-token endpoint.
type AccessTokenResp struct {
	AccessToken string `json:"accessToken"`
}

// MicrosoftDriveHost is Graph GET /me/drive, used to choose the File Picker
// v8 URL (personal vs work). The browser must not infer this from email.
type MicrosoftDriveHost struct {
	ID        string `json:"id"`
	DriveType string `json:"driveType"`
	WebURL    string `json:"webUrl"`
}

/* ------------------------------------------------------------------ helpers */

// decodeCards reads a flashcard attempt's cards (store.AttemptCard JSON).
func decodeCards(raw []byte) []store.AttemptCard {
	out := []store.AttemptCard{}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = []store.AttemptCard{}
	}
	return out
}

// decodeQuestions turns stored question JSON into a free-form array for output.
func decodeQuestions(raw []byte) []map[string]any {
	out := []map[string]any{}
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = []map[string]any{}
	}
	return out
}

// decodeAnswers turns stored answer JSON into a free-form map for output.
func decodeAnswers(raw []byte) map[string]any {
	out := map[string]any{}
	if len(raw) == 0 {
		return out
	}
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]any{}
	}
	return out
}

// EncodeQuestions marshals a free-form question array back to storage bytes.
func EncodeQuestions(qs []map[string]any) json.RawMessage {
	if qs == nil {
		return json.RawMessage("[]")
	}
	b, err := json.Marshal(qs)
	if err != nil {
		return json.RawMessage("[]")
	}
	return b
}

// EncodeRaw marshals any value to json.RawMessage.
func EncodeRaw(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	return b
}

// RequestAccountDeletionReq confirms an irreversible action. The user re-types
// the account email, or the word "delete" when the account has no email, and
// the server verifies it.
type RequestAccountDeletionReq struct {
	ConfirmEmail        Email `json:"confirmEmail" required:"true" minLength:"1" doc:"The account email, or delete for an account with no email"`
	LifecycleGeneration int64 `json:"lifecycleGeneration" required:"true" minimum:"0"`
}

// SetChatPrefsReq sets the Settings → Chat choices; an omitted field keeps
// its value.
type SetChatPrefsReq struct {
	Steps   *string `json:"steps,omitempty" enum:"normal,verbose" doc:"How much of a turn's tool work the chat shows"`
	SendKey *string `json:"sendKey,omitempty" enum:"enter,shift_enter" doc:"The key that sends a message; the other adds a new line"`
}

// RateReviewItemReq rates a flashcard (rating) or a question answered in
// review (score).
type RateReviewItemReq struct {
	MaterialID string               `json:"materialId" minLength:"1"`
	ItemID     string               `json:"itemId" minLength:"1"`
	Rating     int                  `json:"rating" minimum:"1" maximum:"4" doc:"A flashcard's button: 1 Again .. 4 Easy; questions are rated by POST /api/review/check"`
	Session    *ReviewSessionRef    `json:"session,omitempty" doc:"The review session the rating belongs to; the first answer records it"`
	Attempt    *FlashcardAttemptRef `json:"attempt,omitempty" doc:"The flashcard attempt the rating belongs to; the first rating records it (workspace sets only)"`
}

// ReportEditIncidentReq is one editing incident only the browser sees, where
// a user lost or could lose work (human/observability-metering.md,
// 2026-10-05, 2026-10-06). The collaboration service records the room
// incidents itself. Reasons are the tokens the browser sends, nothing else;
// `merge_view` is a note merge view choice that failed, its reason the
// piece's source (Q261).
type ReportEditIncidentReq struct {
	FileID   string `json:"fileId" minLength:"1" maxLength:"64" pattern:"^[A-Za-z0-9_-]+$" doc:"The note (material) or source file"`
	FileKind string `json:"fileKind" enum:"material,source_file"`
	Kind     string `json:"kind" enum:"other_epoch_draft,draft_unrestorable,draft_storage_failed,unconfirmed_edit,offline_episode,discard_unsaved,merge_view"`
	Reason   string `json:"reason,omitempty" enum:"reopen,held,epoch_changed,paused,base_missing,expired,quota,unavailable,write,browser_offline,unreachable,read_only,forbidden,not_found,item_deleted,unreadable,refused,changed,conflict,hidden"`
	// The bytes at risk: the drafts involved, or what the device held unsaved.
	// 1 GiB is far above the 100 MB source state cap.
	SizeBytes *int64 `json:"sizeBytes,omitempty" minimum:"0" maximum:"1073741824"`
}

// ChatPageReq is a PDF page a running turn asked its browser for (the stream's
// page_request event).
type ChatPageReq struct {
	CallID string `json:"callId" minLength:"1" maxLength:"256"`
	JPEG   string `json:"jpeg,omitempty" doc:"The drawn page, a base64 JPEG; absent when the browser couldn't draw it"`
}
