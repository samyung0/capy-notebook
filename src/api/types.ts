/* ============================================================
   Domain types — the single import surface for the mock API, query
   hooks, and UI.

   These are now backed by the orval-generated wire contracts in
   `src/api/gen/model` (reflected from the backend's OpenAPI spec). We
   re-export the generated types directly where they match 1:1, and layer
   thin overrides only where the UI needs a richer shape than the wire can
   express:
     - `questions` stays the discriminated `Question` union (opaque
       `{ [k]: unknown }` on the wire — the frontend owns the polymorphism).
     - a couple of client-only fields (e.g. `SourceFile.ingestPct`).

   Array fields (tags, topics, fileIds, labelIds, questions) are
   non-nullable on the wire: the backend pins them with `nullable:"false"`
   and always emits `[]`, so no null narrowing is needed here.

   Everything else — enums, scalar shapes — comes straight from generated
   code, so it stays in lockstep with the backend.
   ============================================================ */

import type {
  ActivityBlockOutcome,
  ActivityCapture,
  EditorAssetItem,
  FileKind,
  AnonymousEmbed as GenAnonymousEmbed,
  AnonymousNote as GenAnonymousNote,
  AnonymousQuiz as GenAnonymousQuiz,
  AssignmentAttempt as GenAssignmentAttempt,
  AssignmentFormReq as GenAssignmentFormReq,
  AssignmentQuestionReport as GenAssignmentQuestionReport,
  AssignmentReportBody as GenAssignmentReport,
  AttemptDetail as GenAttemptDetail,
  Citation as GenCitation,
  Comment as GenComment,
  CreateCommentReq as GenCreateCommentReq,
  CreateDiscussionReq as GenCreateDiscussionReq,
  CreateEmbeddedMaterialReq as GenCreateEmbeddedMaterialReq,
  CreateMaterialReq as GenCreateMaterialReq,
  CreateQuizReq as GenCreateQuizReq,
  CreateWorkspaceInviteReq as GenCreateWorkspaceInviteReq,
  Discussion as GenDiscussion,
  UserModelSlot as GeneratedModelSlot,
  File as GenFile,
  FilePage as GenFilePage,
  FilePreview as GenFilePreview,
  GradedQuestion as GenGradedQuestion,
  ItemPage as GenItemPage,
  Material as GenMaterial,
  MaterialListItem as GenMaterialListItem,
  MaterialPage as GenMaterialPage,
  MemberAnswer as GenMemberAnswer,
  Message as GenMessage,
  Quiz as GenQuiz,
  ResourceEffectOperation as GenResourceEffectOperation,
  ReviewAnswer as GenReviewAnswer,
  ReviewItem as GenReviewItem,
  ReviewResult as GenReviewResult,
  ReviewSession as GenReviewSession,
  SearchResult as GenSearchResult,
  StudyQuestion as GenStudyQuestion,
  StudySummary as GenStudySummary,
  SubmittedPaper as GenSubmittedPaper,
  TrashItem as GenTrashItem,
  TrashPage as GenTrashPage,
  UpdateCommentReq as GenUpdateCommentReq,
  UpdateWorkspaceMemberReq as GenUpdateWorkspaceMemberReq,
  MaterialKind,
  ResourceEffect,
  SetChatPrefsReq,
  ToolError,
  UndoRefStatus,
  UserChatSendKey,
  UserChatSteps,
  WorkspaceRole,
} from './gen/model';

/* ---------------- pass-through wire contracts ----------------
   Entities, mutation payloads, and the purpose-built bodies of endpoints that
   answer with something other than an entity, so hooks and the forms feeding
   them bind to the wire contract instead of restating it. Contracts whose UI
   shape is richer than the wire (rich text, the Question union,
   non-transferable roles) are overridden further down. */
/** The slots a user may pick a model for. Ingest, retrieval, captioning and
 * rerank are operator-only: they are chosen from the registry and never stored per
 * user, so they are absent from the query enum the server accepts. Quiz is
 * user-selectable and includes in-tab `browser:` keys that never live in
 * model_configs. */
export type ModelSlot = GeneratedModelSlot;
export type {
  AccessCapabilities,
  AccountStatus,
  AddTopicReq,
  Attempt,
  AutoReloadReq,
  AutoReloadResp,
  BillingCheckoutReq,
  BillingInfo,
  CanvasBody,
  CanvasListItem,
  CanvasSnapshotBody,
  CloneFileReq,
  CloneMaterialReq,
  CloneWorkspaceResp as CloneWorkspaceResult,
  CollaborationTokenResponse as MaterialCollaborationToken,
  ContentOrderItem,
  CreateBlankFileReq,
  CreateConversationReq,
  CreateEventReq,
  CreateFlashcardSetReq,
  CreateWorkspaceReq,
  CreditSettings,
  DeletionPreflight,
  // A stored drawing answer's links (`GET /api/drawings/{id}`).
  DrawingOutputBody as StoredDrawingLinks,
  Event as CalendarEvent,
  FileChange,
  Flashcard,
  FlashcardSet,
  HiddenBody,
  HistoryRow,
  ImportSourcesAccepted as SourceImportAcceptedResponse,
  InspectedSourceImport,
  InspectSourceImportRejected,
  InspectSourceImportsReq,
  InspectSourceImportsResponse,
  IntegrationsStatus,
  InvitePreview,
  Invoice,
  InvoiceKind,
  InvoiceList,
  Label,
  LocaleInputBody,
  MarkedDrawing,
  MarkedDrawings,
  MaterialCollaborationState,
  MaterialRef,
  MaterialUpdateResult,
  // Agent activity's Member and App options; MCPCallFilters below is the
  // narrowing they pick.
  MCPCallFilters as MCPCallFilterOptions,
  MCPConnection,
  MCPConnectionList,
  MCPWorkspaceCall,
  MCPWorkspaceCallPage,
  MicrosoftDriveHost,
  ModelOption,
  ModelsResponse,
  ModelThinking,
  MoveFilesReq,
  NoteChange,
  NoteFont,
  Notification as AppNotification,
  NotificationCountOutputBody as NotificationCount,
  NotificationPage,
  NotificationPrefs,
  PaperFile,
  PaymentMethod,
  PendingWorkspaceInvite,
  Ref as ModelRef,
  Region,
  ReloadState,
  ReorderContentReq,
  ReorderTopicsReq,
  ReportEditIncidentReq,
  RequestAccountDeletionReq,
  RetryProcessingInputBody as RetryProcessingReq,
  SetModelPrefsReq,
  ShareRedemption,
  SourceImportStatus,
  SourceUploadPolicy,
  SpendingLimitReq,
  StudyPreferences,
  Submission,
  SubmissionOption,
  SubmissionPage,
  SubmittedPaper,
  SubscriptionBlocker,
  Tag,
  TagInput,
  Task,
  TodoDonePage,
  TodoList,
  TodoWorkspace,
  Topic,
  TopUpReq,
  TransferWorkspaceReq,
  UpdateConversationReq,
  UpdateEventReq,
  UpdateFileReq,
  UpdateFlashcardSetReq,
  UpdateLabelReq,
  UpdateMaterialReq,
  UpdateMeReq,
  UpdateQuizMetadataReq,
  UpdateStandaloneSharingReq,
  UpdateTaskReq,
  UpdateTopicReq,
  UpdateWorkspaceReq,
  UpdateWorkspaceSharingReq,
  URLResp,
  UsageEventPage,
  UsageReport,
  User,
  VoiceTranscription,
  Workspace,
  WorkspaceCollaborator,
  WorkspaceMember,
  WorkspaceStats,
} from './gen/model';
/* ---------------- enums & scalars (straight from the generated spec) ---------------- */
/* Each from its own file: the model barrel re-exports all ~370 generated
   files, and a value export through it loads every one in dev. */
export { AccountState } from './gen/model/accountState';
export { FileStatus } from './gen/model/fileStatus';
export { MaterialKind } from './gen/model/materialKind';
export { NotificationKind } from './gen/model/notificationKind';
export { PlanTier } from './gen/model/planTier';
export { Privacy } from './gen/model/privacy';
export { SearchKind } from './gen/model/searchKind';
export { ShareRole } from './gen/model/shareRole';
export { Slot } from './gen/model/slot';
export { StorageFullBy } from './gen/model/storageFullBy';
export { StorageUsageLevel } from './gen/model/storageUsageLevel';
export { SubscriptionStatus } from './gen/model/subscriptionStatus';
export { UserColor } from './gen/model/userColor';
export { WorkspaceRole } from './gen/model/workspaceRole';

export interface IngestSlots {
  slotsFree: number;
  slotsLimit: number;
  slotsUsed: number;
}

/* ---------------- UI-only color extras (not on the wire) ---------------- */
export type SystemColor =
  | 'success'
  | 'info'
  | 'warning'
  | 'error'
  | 'accent-1'
  | 'accent-2';

/* ---------------- overridden contracts ----------------
   Same generated shape, minus the wire's opaque / client-only fields. */

/** An attempt as the server graded it, also POST /quizzes/{id}/check's
 * response (the attempt so far): `questions` carry their keys and, on each part, `awarded`, plus
 * `itemAwards` (open) or `itemResults` (matching, gaps); `answers` maps part
 * id -> the user's answer (the `Answer` union from grade.ts, kept loose here
 * to avoid an import cycle). */
export type AttemptDetail = Omit<GenAttemptDetail, 'questions'> & {
  questions: Question[];
};
/** One question checked by POST /review/check, /bank/questions/{id}/check or
 * a signed-out /public/.../grade, with its key and awards. */
export type GradedQuestion = Omit<GenGradedQuestion, 'question'> & {
  question: Question;
};

/* List-card thumbnails and live previews (openwiki/thumbnails.md). The wire
   types `thumbnailUrl` and the text-file `preview`; material previews arrive
   as open JSON objects, so the union below narrows them. */

/** Opening characters of an md, txt or other text-kind file. */
export type FileTextPreview = GenFilePreview;
/** One block of a note's live preview. */
export type PreviewBlock =
  | { t: 'h'; text: string; level: number }
  | { t: 'p'; text: string }
  | { t: 'ul'; items: string[] }
  | { t: 'todo'; items: { done: boolean; text: string }[] }
  | { t: 'table'; rows: string[][] }
  | { t: 'math'; tex: string }
  | { t: 'code'; text: string; lang?: string }
  | { t: 'quote'; text: string }
  | { t: 'image' };
/** A quiz's first question; a `gaps` stem marks each blank with U+0001.
 * Matching carries only its left-hand prompts and ordering only its item
 * count, so no preview gives an answer away. */
export interface QuizPreviewQuestion {
  hasChart?: boolean;
  itemCount?: number;
  options?: string[];
  prompts?: string[];
  stem: string;
  type: QuestionType;
}
/** Live card preview stored with a material, at most about 1 KB of JSON. */
export type MaterialPreview =
  | { kind: 'note'; blocks: PreviewBlock[] }
  | { kind: 'quiz'; questionCount: number; first?: QuizPreviewQuestion }
  | {
      kind: 'flashcards';
      cardCount: number;
      first?: { front: string; hasImage: boolean };
    }
  | { kind: 'mindmap' | 'diagram'; source: string };

/** `ingestPct` is transient upload progress, never persisted.
 * `thumbnailUrl` is an hour-stable presigned page-1 image. */
export type SourceFile = GenFile & { ingestPct?: number };
export type MaterialListItem = Omit<GenMaterialListItem, 'preview'> & {
  preview?: MaterialPreview;
};
/** GET /workspaces/{id}/recent: the empty viewer's newest files and
 * materials, open to every reader of the workspace. */
export interface WorkspaceRecent {
  files: SourceFile[];
  materials: MaterialListItem[];
}
/** GET /recent: the caller's newest opens (creating counts), each row
 * exactly one of file and material. */
export interface RecentOpen {
  file?: SourceFile;
  material?: MaterialListItem;
  openedAt: string;
}
export interface RecentPage {
  items: RecentOpen[];
}
/** File rows carry the File thumbnail fields, material rows a MaterialPreview. */
export type TrashItem = Omit<GenTrashItem, 'preview'> & {
  preview?: FileTextPreview | MaterialPreview;
};
/** A file the viewer has resolved through GET /files/{id}/links: `url` is a
 * short-lived presigned read, the only URL the browser ever holds for file
 * bytes; `previewUrl` is a presence marker for PDF sources. */
/** A file as a view shows it: its link, and its SHA-256 where the link names
 * one (a device copy's key, sourceCache.ts). */
export type ViewableFile = SourceFile & { sha?: string; url: string };

export type SearchResult = GenSearchResult;

/** GET /quizzes/{id}: the quiz to view or take, answer-free (the wire keeps
 * questions opaque). */
export type Quiz = Omit<GenQuiz, 'questions'> & {
  questions: LearnerQuestion[];
};
/** GET /quizzes/{id}/edit, for whoever may edit, and the responses of the
 * create, content, metadata, sharing and clone routes: with keys. */
export type EditableQuiz = Omit<GenQuiz, 'questions'> & {
  questions: Question[];
};
/** A shared standalone quiz as signed-out visitors read it, answer-free. */
export type AnonymousQuiz = Omit<GenAnonymousQuiz, 'questions'> & {
  questions: LearnerQuestion[];
};
/** A quiz or flashcard set embedded in a shared note, as its visitors read
 * it: quizzes answer-free, sets with written cards only. */
export type AnonymousEmbed = Omit<GenAnonymousEmbed, 'questions'> & {
  questions?: LearnerQuestion[];
};
/** A shared standalone note, with the quizzes and sets it embeds. */
export type AnonymousNote = Omit<GenAnonymousNote, 'embeds'> & {
  embeds: AnonymousEmbed[];
};
export type {
  AnonymousFilm,
  AnonymousFlashcards,
  CheckBankQuestionReq,
  CheckReviewItemReq,
  GradeAnonymousQuizReq,
} from './gen/model';
/** A card or question in a review session; questions are answer-free and
 * checked through POST /review/check. */
export type ReviewItem = Omit<GenReviewItem, 'question'> & {
  question?: LearnerQuestion;
};
/** A topic page's or Frequently wrong's question with its latest result;
 * `question` is its answer-free content where it can be practised. */
export type StudyQuestion = Omit<GenStudyQuestion, 'question'> & {
  question?: LearnerQuestion;
};
/** A member's latest answer to a question for a class's staff: the question
 * as checked, key and marks included, and the answers given. */
export type MemberAnswer = Omit<GenMemberAnswer, 'question' | 'answers'> & {
  question: Question;
  answers: Answers;
};
/** An item answered earlier in a resumed session, with its record; a
 * question is the graded one, key included, with the answers given. */
export type ReviewAnswer = Omit<GenReviewAnswer, 'question' | 'answers'> & {
  question?: Question;
  answers?: Answers;
};
/** A session's result page: its Past reviews row, every answered item and
 * how many did better than before the session. */
export type ReviewResult = Omit<GenReviewResult, 'items'> & {
  items: ReviewAnswer[];
};
export type ReviewSession = Omit<GenReviewSession, 'items' | 'done'> & {
  items: ReviewItem[];
  done: ReviewAnswer[];
};
/** The Study tab's summary; Quick review holds cards and single-part quick
 * questions. */
export type StudySummary = Omit<GenStudySummary, 'quickReview'> & {
  quickReview: ReviewItem[];
};
export type {
  Assignment,
  AssignmentAnswerRow,
  AssignmentFile,
  AssignmentFileRef,
  AssignmentFormReq,
  AssignmentGradeInputBody as AssignmentGradeReq,
  AssignmentItemReport,
  AssignmentList,
  AssignmentManage,
  AssignmentMark,
  AssignmentMemberRow,
  AssignmentMine,
  AssignmentPartMark,
  AssignmentPartReport,
  AssignmentPublishError,
  AssignmentWrongAnswer,
  BankMarksOutputBody as BankTopicMarks,
  BankProgressOutputBody as BankProgress,
  BankSummaryOutputBody as BankTopicSummary,
  BankSummaryQuestion,
  Cover as CoverConfig,
  LearningOverview,
  LearningRow,
  LearningSession,
  LearningWorkspace,
  MemberActivity,
  MemberAssignment,
  MemberProfile,
  MemberProgress,
  MembersProgress,
  MembersTopic,
  PaperFileReq,
  PastReview,
  Practice,
  PracticeItem,
  PracticeReview,
  RateReviewItemReq,
  ReviewEvidence,
  ReviewSessionRef,
  ReviewSuggestion,
  Row as BankListRow,
  SessionScore,
  StudyTopics,
  SummaryTopic,
  TopicProgress as BankTopicProgress,
  UnfinishedSession,
  WorkspaceActivity,
  WorkspaceDashboard,
  WorkspaceKind,
} from './gen/model';

/** A graded question of a submitted assignment: a part left waiting for the
 * owner is `pending`; a comment and who wrote it sit on the question. */
export type AssignmentGradedPart = QuestionPart & {
  markedBy?: string;
  /** Staff only: the AI's marks per marking point. */
  aiAwards?: number[];
  /** Staff only: why the AI left it unmarked (mock T3): no credits, a grading
   * failure, or a file of the paper it can't read (Q730). */
  aiError?: 'credits' | 'error' | 'file';
  /** A paper's part: the pages of the paper its answer was read on. */
  pages?: number[];
  /** A marking run holds it now (Q729). */
  marking?: boolean;
};
export type AssignmentGradedQuestion = Omit<Question, 'parts'> & {
  parts: AssignmentGradedPart[];
  comment?: string;
  commentBy?: string;
  commentByName?: string;
  commentByAvatarUrl?: string;
};
/** A try at a marked assignment. Running, its questions are answer-free;
 * submitted, they are graded, and hold no keys unless `showAnswers`. */
export type AssignmentAttempt = Omit<
  GenAssignmentAttempt,
  'answers' | 'questions'
> & {
  answers: Answers;
  questions: (AssignmentGradedQuestion | LearnerQuestion)[];
};
export type AssignmentQuestionReport = Omit<
  GenAssignmentQuestionReport,
  'question'
> & { question: Question };
export type AssignmentReport = Omit<GenAssignmentReport, 'questions'> & {
  questions: AssignmentQuestionReport[];
};

/** A suggested review's leading mode. */
export type ReviewMode = NonNullable<GenReviewSession['mode']>;
/** Why a session served an item: never rated, missed before, or fading. */
export type ReviewReason = NonNullable<GenReviewItem['reason']>;
/** What a new review session draws from: a suggestion's group and mode, or
 * the whole workspace without a mode. */
export interface ReviewStart {
  /** The start dialog's choices: the session's size and which come first. */
  count?: number;
  group: GenReviewSession['group'];
  /** `quiz` serves questions only (Practice's topic sessions). */
  items?: 'quiz';
  mode?: ReviewMode;
  order?: 'recommended' | 'unattempted' | 'incorrect';
  topicId?: string;
}
export type AttemptKind = import('./gen/model').Attempt['kind'];
export type HistorySort = ListStudyHistorySort;
export type HistoryKind = HistoryRow['kind'];
export type HistoryStatus = HistoryRow['status'];
export interface HistoryParams {
  dir?: 'asc';
  kinds?: HistoryKind[];
  materialId?: string;
  sort?: HistorySort;
  statuses?: HistoryStatus[];
  workspaceIds?: string[];
}
export type UsageEventSort = ListUsageEventsSort;
export interface UsageEventParams {
  dir?: 'asc';
  sort?: UsageEventSort;
}

/* ---------------- overridden request bodies ----------------
   Same wire contract with the UI-facing shape restored: the Question union,
   Plate values, and roles that cannot be granted through a normal write. */
export type CreateQuizReq = Omit<GenCreateQuizReq, 'questions'> & {
  questions?: Question[];
};
export type {
  AttemptCard,
  CheckQuizQuestionReq,
  ItemAttempts,
  PreviousAttempt,
} from './gen/model';

export type CreateMaterialReq = Omit<GenCreateMaterialReq, 'content'> & {
  content?: import('@/features/materials/document').MaterialDocument;
};
/** A quiz or flashcard set authored inside a note; the wire keeps questions opaque. */
export type CreateEmbeddedMaterialReq = Omit<
  GenCreateEmbeddedMaterialReq,
  'questions'
> & { questions?: Question[] };
export type CreateDiscussionReq = GenCreateDiscussionReq;
export type CreateCommentReq = GenCreateCommentReq;
export type UpdateCommentReq = GenUpdateCommentReq;

/** Ownership moves through the transfer endpoint, never through an invite or a
 * role change, so those bodies exclude it. */
export type AssignableRole = Exclude<WorkspaceRole, 'owner'>;
export type CreateWorkspaceInviteReq = Omit<
  GenCreateWorkspaceInviteReq,
  'role'
> & { role: AssignableRole };
export type UpdateWorkspaceMemberReq = Omit<
  GenUpdateWorkspaceMemberReq,
  'role'
> & { role: AssignableRole };

/* ---------------- chat ----------------
   Conversation + Message + Citation are modelled on the wire (huma) and come
   from the generated spec. ChatMessage is the UI-facing turn: the generated
   Message shape with role/status narrowed to unions and an optional client-only
   `pending` flag while a temp (pre-persisted) row streams. */
/** A shared-library figure a chat answer shows (`figure:<id>`). */
export type {
  Conversation,
  ConversationPage,
  FileLinks,
  LibraryFigure,
} from './gen/model';

/** `n` is the passage number the answer program cites; its index in the
 * message's citation list is the number the reader sees. An account chat's
 * citations say where the source lives: `workspaceId` and `workspaceName`
 * ("" for No workspace); a workspace chat's carry neither. */
export type Citation = GenCitation & {
  chunkId?: string;
  n?: number;
};

/* Shared agent-tool result contract (server/internal/agenttools). A tool block
   without an outcome is still running in the browser; the outcome, safe error
   and durable resource effects arrive on tool_end and are what history stores. */
/* Trash: owner-only bin for source files and materials. */
export type {
  AgentOperation as OperationReceipt,
  ResourceEffect,
  ResourceRef,
  ToolError,
  TrashActionReq,
  Trashed,
  UndoEditReq,
  UndoPayload,
  UndoRef,
} from './gen/model';
export type ToolOutcome = ActivityBlockOutcome;
/** How much of a turn's tool work the chat shows (`User.chatSteps`). */
export type ChatSteps = UserChatSteps;
/** Which key sends a chat message (`User.chatSendKey`). */
export type ChatSendKey = UserChatSendKey;
/** The Settings → Chat choices to save; omitted ones keep their value. */
export type ChatPrefs = SetChatPrefsReq;

import type {
  Customization as GenCustomization,
  PageFrame as GenPageFrame,
  PageFrameColor,
  PageFrameFrostedItem,
} from './gen/model';

export type {
  PageFrameColor,
  PageFrameColours,
  PageFramePattern,
} from './gen/model';
/** A panel that can frost over the page frame: the left, centre or right one. */
export type FrostPanel = PageFrameFrostedItem;
/** The painted page frame (src/theme/pageFrame.ts); always 1 to 3 colours. */
export type PageFrame = Omit<GenPageFrame, 'dots' | 'frosted'> & {
  dots: PageFrameColor[];
  frosted: FrostPanel[];
};
/** The app's look as Sync stores it on the account. */
export type Customization = Omit<GenCustomization, 'pageFrame'> & {
  pageFrame: PageFrame;
};
export type ResourceEffectOperation = GenResourceEffectOperation;
export type UndoStatus = UndoRefStatus;

export type ActivityBlock =
  | { id: string; kind: 'narration'; text: string }
  | {
      /** Commands applied of `total`: a running call's tool_progress, or a
       * call that ended with some unapplied (Epo 2026-10-23, Q171). */
      applied?: number;
      callId: string;
      capture?: ActivityCapture;
      /** The row's human label: a title, a query, "page 4". */
      detail?: string;
      effects?: ResourceEffect[];
      /** RFC 3339, the retrieval service's clock; tool_end brings endedAt. */
      endedAt?: string;
      error?: ToolError;
      id: string;
      kind: 'tool';
      name: string;
      outcome?: ToolOutcome;
      startedAt?: string;
      total?: number;
    };

export type WireMessage = Omit<GenMessage, 'citations'> & {
  activity?: ActivityBlock[];
  citations?: Citation[] | null;
};

export type ChatRole = 'user' | 'assistant' | 'system';
export type ChatStatus = 'streaming' | 'complete' | 'aborted' | 'error';
/** The waiting phases: for the per-user limiter (sent by the API) and for an
 * AI process slot (sent by the pipeline), shown in the trace (Q268). */
export type ChatWaitingPhase = 'waiting_limit' | 'waiting_capacity';
export type ChatPhase =
  | 'planning'
  | 'running_tools'
  | 'answering'
  | ChatWaitingPhase;

export interface ChatMessage {
  activity?: ActivityBlock[];
  citations?: Citation[];
  content: string;
  conversationId?: string;
  createdAt?: string;
  currentBlockId?: string;
  currentBlockText?: string;
  error?: string;
  id: string;
  modelDisplayName?: string;
  modelSlug?: string;
  modelVersion?: number;
  phase?: ChatPhase;
  providerSlug?: string;
  role: ChatRole;
  status: ChatStatus;
}

export type {
  CognitiveLevel,
  LearnerQuestion,
  Question,
  QuestionAnswer,
  QuestionBlock,
  QuestionPart,
  QuestionType,
} from '@/features/questions/types';
/* Shared authored question contract. The wire stores it as opaque JSON. */
export { QUESTION_TYPES } from '@/features/questions/types';

import type {
  LearnerQuestion,
  Question,
  QuestionPart,
  QuestionType,
} from '@/features/questions/types';
import type { Answers } from '@/features/quizzes/grade';
import type {
  HistoryRow,
  ListItemsScope,
  ListItemsSort,
  ListOwnedFilesScope,
  ListOwnedFilesSort,
  ListStudyHistorySort,
  ListUsageEventsSort,
} from './gen/model';

/* ---------------- Generate (request options, not wire response types) ----------------
   Every generation is scoped: `topics` (ids) and/or `fileIds` narrow the
   source material. The backend resolves topic ids to their member files (for
   retrieval) and to names (for display + the LLM scope hint). Empty scope means
   the whole workspace. */
export type {
  ConfirmExtractionReq,
  CreateExtractionReq,
  Extraction,
  ExtractionFile,
  ExtractionFound,
  ExtractionFoundQuestion,
  ExtractionReport,
} from './gen/model';
export type GenerateKind = Exclude<MaterialKind, 'note' | 'canvas'>;

/** A quiz written from sources (Make my own practice). */
export interface GenerateOptions {
  count: number;
  fileIds: string[];
  /** A graded quiz's settings: made with the quiz (GenerateReq.gradedQuiz). */
  gradedQuiz?: GenAssignmentFormReq;
  /** The user's own words to the model (GenerateReq.instructions). */
  instructions?: string;
  mix?: boolean;
  title: string;
  topics: string[]; // topic ids
  types: QuestionType[];
}

/* ---------------- Study materials ----------------
   Persisted, workspace-scoped (not topic-scoped) study artifacts rendered
   in-pane. Mindmaps and diagrams are markdown documents (mermaid fences);
   quizzes and flashcardSets are referenced by the unified materials index. */
/** `content` is the rich Plate document; the wire keeps its nodes opaque. */
export type Material = Omit<GenMaterial, 'content'> & {
  /** Read without its body: this device holds its own copy of the note. */
  contentOmitted?: boolean;
  content: import('@/features/materials/document').MaterialDocument;
};

/* Owner-scoped, paginated listings behind the Files page. */
export type {
  EditorAssetItem,
  FileKind,
  FilmDisplay,
  ItemType,
} from './gen/model';
/** Pages whose rows carry the narrowed preview types above. */
export type FilePage = Omit<GenFilePage, 'items'> & { items: SourceFile[] };
export type TrashPage = Omit<GenTrashPage, 'items'> & { items: TrashItem[] };
export type MaterialListKind = 'note' | 'quiz' | 'flashcards';
export type MaterialListLocation = 'workspace' | 'standalone';
export type MaterialPage = Omit<GenMaterialPage, 'items'> & {
  items: MaterialListItem[];
};
/** GET /materials. owned: the caller's own blocks; member: every block they
 * can open, as the workspace canvas reads a workspace's quizzes and sets. */
export interface MaterialListParams {
  kinds?: MaterialKind[];
  locations?: MaterialListLocation[];
  scope?: 'owned' | 'member';
  workspaceIds?: string[];
}
export type FileListSort = ListOwnedFilesSort;
/** A file with no workspace is standalone, its uploader's alone. */
export type FileListLocation = MaterialListLocation;
/** owned: what the caller pays for (My files); all: also every file of its
 * own and member workspaces (All files); member: what it can open. */
export type FileListScope = ListOwnedFilesScope;
export interface FileListParams {
  dir?: 'asc' | 'desc';
  kinds?: FileKind[];
  locations?: FileListLocation[];
  /** Name contains, any case. */
  q?: string;
  scope?: FileListScope;
  sort?: FileListSort;
  workspaceIds?: string[];
}

/** One row of the Files page's list (GET /api/items): a file, a handed-in
 * submission, a block or an embedded image or audio clip; to the user each is
 * a file (Epo 2026-11-09). */
export type Item =
  | { type: 'file'; file: SourceFile }
  | { type: 'submission'; submission: GenSubmittedPaper }
  | { type: 'material'; material: MaterialListItem }
  | { type: 'embed'; embed: EditorAssetItem };
export type ItemPage = Omit<GenItemPage, 'items'> & { items: Item[] };
export type ItemKind = FileKind | MaterialListKind;
export type ItemListSort = ListItemsSort;
/** owned: what the caller pays for (My files); all: also every file and block
 * of its own and member workspaces (All files). */
export type ItemListScope = ListItemsScope;
export interface ItemListParams {
  dir?: 'asc' | 'desc';
  kinds?: ItemKind[];
  locations?: FileListLocation[];
  /** Keeps rows whose shown name holds this text. */
  q?: string;
  scope?: ItemListScope;
  sort?: ItemListSort;
  workspaceIds?: string[];
}

/* Attribution of a material or file written from the shared knowledge library,
   rendered outside the editable document so a user cannot delete the credit. */
export type {
  Provenance,
  ProvenanceBook,
  QuestionCredit,
} from './gen/model';

/* ---------------- Plate collaboration ---------------- */
export type MaterialComment = GenComment;
export type MaterialDiscussion = GenDiscussion;

export type {
  BrowserSourceSession as SourceSession,
  MaterialAuthor,
  PDFAnnotationKind,
  PDFPoint,
  PDFRect,
  SourceCollaborationToken,
  SourceProcessResult,
  WorkspaceSummary,
  WorkspaceSummaryFile,
  WorkspaceSummaryTopic,
} from './gen/model';
/** A stroke is never null: the generated model only reads Go's slice type. */
export type PDFAnnotation = Omit<
  import('./gen/model').PDFAnnotation,
  'rects' | 'strokes'
> & {
  rects: import('./gen/model').PDFRect[];
  strokes: import('./gen/model').PDFPoint[][];
};
export type PDFAnnotationList = Omit<
  import('./gen/model').PDFAnnotationList,
  '$schema' | 'marks'
> & {
  marks: PDFAnnotation[];
};
export type PDFAnnotationChanges = {
  sourceIdentity: string;
  save: PDFAnnotation[];
  remove: string[];
};

/** Agent activity's narrowing on the server: one member, one app. */
export type MCPCallFilters = Pick<
  import('./gen/model').ListWorkspaceMCPCallsParams,
  'clientId' | 'userId'
>;

/* Item banks (todo-question-banks.md): banks of people's own, shared with
   workspaces and by link; a question carries its keys, which every reader of
   its bank sees. */
export type {
  BankQuestionsCopyReq,
  BankQuizReq,
  CopyItemBankQuestionsReq,
  CreateItemBankReq,
  ItemBank,
  ItemBankPrivacy,
  ItemBankQuestionReq,
  ItemBankRole,
  ItemBankShare,
  ItemBankShareRole,
  ItemBankTag,
  ListItemBankQuestionsParams,
  UpdateItemBankReq,
} from './gen/model';
export type ItemBankQuestion = Omit<
  import('./gen/model').ItemBankQuestion,
  'question'
> & { question: Question };

/* Explore (Epo 2026-12-03, the Gallery mock): one list of what accounts share
   with every signed-in account. A bank's newest question comes answer-free in
   the question format; a quiz's and a set's preview is Files' MaterialPreview. */
export type {
  ExploreAuthor,
  ExploreCounts,
  ExploreItemKind,
  ExploreKind,
  ExploreParams,
  ExploreSort,
} from './gen/model';
export type ExploreItem = Omit<
  import('./gen/model').ExploreItem,
  'preview' | 'question'
> & { preview?: MaterialPreview; question?: LearnerQuestion };
export type ExplorePage = Omit<import('./gen/model').ExplorePage, 'items'> & {
  items: ExploreItem[];
};
export type ItemBankPage = Omit<import('./gen/model').ItemBankPage, 'items'> & {
  items: ItemBankQuestion[];
};
