import type {
  QueryClient,
  QueryFilters,
  QueryKey,
} from '@tanstack/react-query';
import {
  focusManager,
  hashKey,
  type InfiniteData,
  infiniteQueryOptions,
  keepPreviousData,
  matchQuery,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import { toastAccessLost } from '@/features/collaboration/accessLostNotice';
import { legacyOfficeTarget } from '@/features/files/fileUtils';
import {
  codingOutputs,
  withCodingOutputs,
} from '@/features/quizzes/coding/submit';
import { forgetDrawingBoards } from '@/features/quizzes/drawing/drawingBoards';
import {
  answersForCheck,
  answersForSave,
  type DrawingValue,
  drawingUpload,
} from '@/features/quizzes/drawing/drawingValue';
import type { Answers } from '@/features/quizzes/grade';
import {
  durationBucket,
  failureReason,
  ingestFailReason,
  ingestStageCode,
  ingestTracker,
  sizeBucket,
  track,
  trackItemCloned,
} from '@/lib/analytics';
import { MATERIAL_TOKEN_STALE_MS, NOTIFICATION_PAGE_SIZE } from '@/lib/const';
import { dropOpen, type OpenKey, takeOpen } from '@/lib/sentOpens';
import { holdsNoteCopy } from '@/lib/sourceCache';
import {
  forgetUndoPayload,
  keepUndoPayloads,
  sawRoom,
} from '@/lib/undoPayloads';
import { emitSyncedCustomization } from '@/theme/customizationEvents';
import { USE_MSW } from './auth';
import { api, isApiError, qk } from './client';
import { sourceClientUploadId, uploadDirect } from './directUpload';
import {
  type IngestEvent,
  type NotificationStreamEvent,
  readEventStream,
  type StreamEvent,
} from './eventStream';
import { pagedRows } from './paged';
import { freshAnswer, invalidateItems, isMissing } from './queryClient';
import { persisted } from './queryPersistence';
import type {
  AccountStatus,
  Assignment,
  AssignmentAttempt,
  AssignmentFormReq,
  AssignmentList,
  AssignmentMark,
  AssignmentReport,
  AttemptDetail,
  AutoReloadReq,
  AutoReloadResp,
  BankQuestionsCopyReq,
  BankQuizReq,
  BillingCheckoutReq,
  BillingInfo,
  CalendarEvent,
  ChatPrefs,
  ChatStatus,
  CheckQuizQuestionReq,
  CloneFileReq,
  CloneMaterialReq,
  CloneWorkspaceResult,
  ConfirmExtractionReq,
  ContentOrderItem,
  Conversation,
  ConversationPage,
  Copied,
  CreateBlankFileReq,
  CreateCommentReq,
  CreateDiscussionReq,
  CreateEmbeddedMaterialReq,
  CreateEventReq,
  CreateExtractionReq,
  CreateFlashcardSetReq,
  CreateMaterialReq,
  CreateQuizReq,
  CreateWorkspaceInviteReq,
  CreateWorkspaceReq,
  Customization,
  DeletionPreflight,
  DroppedAsset,
  EditableQuiz,
  EditorAssetItem,
  ExplorePage,
  ExploreParams,
  Extraction,
  FileLinks,
  FileListParams,
  FilePage,
  FilmsShownIn,
  Flashcard,
  FlashcardSet,
  GenerateOptions,
  HiddenBody,
  HistoryParams,
  HistoryRow,
  IngestSlots,
  InspectSourceImportsReq,
  InspectSourceImportsResponse,
  IntegrationsStatus,
  InvitePreview,
  InvoiceList,
  Item,
  ItemAttempts,
  ItemListParams,
  ItemPage,
  Label,
  LearningOverview,
  LibraryFigure,
  MarkedDrawings,
  Material,
  MaterialCollaborationState,
  MaterialCollaborationToken,
  MaterialComment,
  MaterialDiscussion,
  MaterialListItem,
  MaterialListParams,
  MaterialPage,
  MaterialRef,
  MaterialUpdateResult,
  MCPCallFilterOptions,
  MCPCallFilters,
  MCPConnection,
  MCPConnectionList,
  MCPWorkspaceCallPage,
  MemberAnswer,
  MemberProfile,
  MembersProgress,
  MoveFilesReq,
  NotificationCount,
  NotificationPage,
  NotificationPrefs,
  OperationReceipt,
  PendingWorkspaceInvite,
  Practice,
  Privacy,
  Question,
  Quiz,
  RateReviewItemReq,
  RecentPage,
  RequestAccountDeletionReq,
  RetryProcessingReq,
  ReviewResult,
  ReviewSession,
  ReviewStart,
  SearchResult,
  SlideFilmTarget,
  SourceFile,
  SourceUploadPolicy,
  SpendingLimitReq,
  StudyPreferences,
  StudyQuestion,
  StudyTopics,
  Submission,
  SubmissionPage,
  Tag,
  Task,
  TodoDonePage,
  TodoList,
  Topic,
  TopUpReq,
  TrashActionReq,
  TrashItem,
  TrashPage,
  UndoEditReq,
  UndoPayload,
  UpdateCommentReq,
  UpdateConversationReq,
  UpdateEventReq,
  UpdateFileReq,
  UpdateFlashcardSetReq,
  UpdateLabelReq,
  UpdateMaterialReq,
  UpdateMeReq,
  UpdateStandaloneSharingReq,
  UpdateTaskReq,
  UpdateTopicReq,
  UpdateWorkspaceMemberReq,
  UpdateWorkspaceReq,
  UpdateWorkspaceSharingReq,
  URLResp,
  UsageEventPage,
  UsageEventParams,
  UsageReport,
  User,
  VoiceTranscription,
  WireMessage,
  Workspace,
  WorkspaceCollaborator,
  WorkspaceDashboard,
  WorkspaceMember,
  WorkspaceRecent,
  WorkspaceStats,
} from './types';

export interface QueryUiOptions {
  errorBoundary?: false | 'unlessMissing';
}

export interface MutationUiOptions {
  errorToast?: false;
}

function queryMeta(options?: QueryUiOptions) {
  return options?.errorBoundary === undefined
    ? undefined
    : { errorBoundary: options.errorBoundary };
}

function mutationMeta(options?: MutationUiOptions) {
  return options?.errorToast === false
    ? ({ errorToast: false } as const)
    : undefined;
}

/** Optimistic writes to one cache share a mutation key, and only the last of
 * them to settle refetches: an earlier write's refetch can return before a
 * later write lands and overwrite its optimistic value. */
function refetchIfLast(
  qc: QueryClient,
  mutationKey: QueryKey,
  refetch: () => Promise<unknown>
) {
  return qc.isMutating({ mutationKey }) === 1 ? refetch() : undefined;
}

/** Shared key for optimistic file, material and topic ordering writes. */
const contentMutationKey = (wsId: string) =>
  ['workspace', wsId, 'content'] as const;

function refetchContentIfLast(qc: QueryClient, wsId: string) {
  return refetchIfLast(qc, contentMutationKey(wsId), () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: qk.files(wsId) }),
      qc.invalidateQueries({ queryKey: qk.materials(wsId) }),
      qc.invalidateQueries({ queryKey: qk.topics(wsId) }),
    ])
  );
}

/* ---------------- account / shell ---------------- */
export const meQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<User>('/me'),
    queryKey: qk.me,
    // Plan and account banners follow a plan change made in another tab
    // (Checkout, the portal, Stripe's emails).
    refetchOnWindowFocus: 'always',
  });
export const useMe = (options?: QueryUiOptions) =>
  useQuery({ ...meQuery(), meta: queryMeta(options) });

export const ingestSlotsQuery = () =>
  queryOptions({
    queryFn: () => api.get<IngestSlots>('/me/ingest-slots'),
    queryKey: qk.ingestSlots,
  });
export const useIngestSlots = (options?: QueryUiOptions) =>
  useQuery({ ...ingestSlotsQuery(), meta: queryMeta(options) });

/** One library figure for a chat answer; an id names one figure forever. */
export const useLibraryFigure = (id: string, options?: QueryUiOptions) =>
  useQuery({
    gcTime: Number.POSITIVE_INFINITY,
    meta: queryMeta(options),
    queryFn: () =>
      api.get<LibraryFigure>(`/library/figures/${encodeURIComponent(id)}`),
    queryKey: qk.libraryFigure(id),
    staleTime: Number.POSITIVE_INFINITY,
  });

const noteAIKey = ['note-ai'] as const;

/** Turns note AI on or off, shown at once in the me cache. Saves go out in
 * order and only the last one to settle refetches, so a slower earlier
 * response never shows an older state. */
export function useSetNoteAI() {
  const qc = useQueryClient();
  const queue = useRef(Promise.resolve());
  return useMutation({
    mutationFn: (enabled: boolean) => {
      const request = queue.current.then(() =>
        api.patch<void>('/me/note-ai', { enabled })
      );
      queue.current = request.then(
        () => undefined,
        () => undefined
      );
      return request;
    },
    mutationKey: noteAIKey,
    onMutate: async (enabled) => {
      await qc.cancelQueries({ queryKey: qk.me });
      qc.setQueryData<User>(qk.me, (me) =>
        me ? { ...me, noteAiEnabled: enabled } : me
      );
    },
    onSettled: () =>
      refetchIfLast(qc, noteAIKey, () =>
        qc.invalidateQueries({ queryKey: qk.me })
      ),
  });
}

export const deletionPreflightQuery = () =>
  queryOptions({
    queryFn: () => api.get<DeletionPreflight>('/account/deletion'),
    queryKey: qk.deletionPreflight,
  });
export const useDeletionPreflight = (enabled = true) =>
  useQuery({ ...deletionPreflightQuery(), enabled });

export function useRequestAccountDeletion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (request: RequestAccountDeletionReq) =>
      api.post<AccountStatus>('/account/deletion', request),
    onError: () => {
      void qc.invalidateQueries({ queryKey: qk.deletionPreflight });
    },
    onSuccess: (status) => {
      qc.setQueryData<User>(qk.me, (me) => me && { ...me, account: status });
      void qc.invalidateQueries({ queryKey: qk.deletionPreflight });
      void qc.invalidateQueries({ queryKey: qk.me });
    },
  });
}

export function useTransferWorkspace(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (recipientId: string) =>
      api.post<Workspace>(`/workspaces/${workspaceId}/transfer`, {
        recipientId,
      }),
    onSuccess: (ws) => {
      qc.setQueryData(qk.workspace(workspaceId), ws);
      void qc.invalidateQueries({ queryKey: qk.workspaceMembers(workspaceId) });
      void qc.invalidateQueries({ queryKey: qk.workspaces() });
      void qc.invalidateQueries({ queryKey: qk.deletionPreflight });
      void qc.invalidateQueries({ queryKey: qk.me });
    },
  });
}

export const useSearch = (q: string, options?: QueryUiOptions) =>
  useQuery({
    enabled: q.trim().length > 0,
    meta: queryMeta(options),
    queryFn: () =>
      api.get<SearchResult[]>(`/search?q=${encodeURIComponent(q)}`),
    queryKey: qk.search(q),
  });

type NotificationCache = InfiniteData<NotificationPage, string>;

/** The notifications page's list; the nav's dot rides on the separate unread
 * count. */
export const useNotifications = (options?: QueryUiOptions) =>
  useInfiniteQuery<
    NotificationPage,
    Error,
    NotificationCache,
    typeof qk.notifications,
    string
  >({
    ...persisted,
    getNextPageParam: (page) => page.next || undefined,
    initialPageParam: '',
    meta: queryMeta(options),
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams({
        limit: String(NOTIFICATION_PAGE_SIZE),
      });
      if (pageParam) query.set('before', pageParam);
      return api.get<NotificationPage>(`/notifications?${query}`);
    },
    queryKey: qk.notifications,
    refetchOnWindowFocus: true,
  });

export const useUnreadNotificationCount = (options?: QueryUiOptions) =>
  useQuery({
    ...persisted,
    meta: queryMeta(options),
    queryFn: () => api.get<NotificationCount>('/notifications/unread-count'),
    queryKey: qk.notificationUnread,
  });

type AssignmentEvent = Extract<
  NotificationStreamEvent,
  { assignmentId: string }
>;
const assignmentListeners = new Set<(event: AssignmentEvent) => void>();

/** Hears each assignment event as it arrives: an attempt open on the page ends
 * or takes the new questions with it, and nothing else minds. */
export function onAssignmentEvent(listener: (event: AssignmentEvent) => void) {
  assignmentListeners.add(listener);
  return () => {
    assignmentListeners.delete(listener);
  };
}

/** Reads the active queries `filters` match once more after a first read in
 * flight lands. TanStack resends only a read of data a query already holds;
 * a first read is joined instead and its answer clears the invalidation, so
 * a change made while it was out (a card saved as the page comes back from
 * Stripe) would stay unseen. Call it beside the refetch or invalidation. */
export function readAgainOnLanding(qc: QueryClient, filters: QueryFilters) {
  for (const query of qc
    .getQueryCache()
    .findAll({ ...filters, type: 'active' })) {
    if (
      query.state.data !== undefined ||
      query.state.fetchStatus !== 'fetching'
    )
      continue;
    void query.promise?.then(
      () =>
        qc.refetchQueries({
          exact: true,
          queryKey: query.queryKey,
          type: 'active',
        }),
      () => undefined
    );
  }
}

// A class's submissions arrive in bursts; one refetch answers them.
let todoTimer: ReturnType<typeof setTimeout> | undefined;

export function applyNotificationEvent(
  qc: QueryClient,
  event: NotificationStreamEvent
) {
  // Something on To do changed (Epo 2026-11-08): its lists and the nav dot.
  if (event.type === 'todo') {
    clearTimeout(todoTimer);
    // The class Dashboards' To do reads each class's assignments.
    todoTimer = setTimeout(() => {
      void qc.invalidateQueries({ queryKey: qk.todo });
      void qc.invalidateQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === 'workspace' && queryKey[3] === 'assignments',
      });
    }, 1000);
    return;
  }
  // A standalone file's ingest progress (no workspace to stream it on).
  if (event.type === 'ingest') {
    applyIngestEvent(qc, null, event);
    return;
  }
  if (event.type === 'chat_turn') {
    applyChatTurn(qc, event.conversationId, event.status);
    return;
  }
  if (
    event.type === 'assignment_closed' ||
    event.type === 'assignment_republished' ||
    event.type === 'assignment_updated'
  ) {
    for (const listener of assignmentListeners) listener(event);
    return;
  }
  if (event.type === 'extraction') {
    void qc
      .fetchQuery({ ...extractionQuery(event.extractionId), staleTime: 0 })
      .then((run) => {
        void qc.invalidateQueries({ queryKey: qk.materials(run.workspaceId) });
        extractionEndListener?.(run);
      })
      .catch(() => undefined);
    return;
  }
  // Stripe or the reload worker changed billing. A pending billing save
  // refetches when it settles, so it is left to that refetch.
  if (event.type === 'billing') {
    if (qc.isMutating({ mutationKey: qk.billing }) === 0) {
      void qc.invalidateQueries({ queryKey: qk.billing });
      readAgainOnLanding(qc, { queryKey: qk.billing });
    }
    return;
  }
  // A device synced its look (the sender hears it too and finds its own).
  if (event.type === 'customization') {
    void qc
      .fetchQuery({ ...meQuery(), staleTime: 0 })
      .then((me) => {
        if (me.customization) emitSyncedCustomization(me.customization);
      })
      .catch(() => undefined);
    return;
  }
  // The list joins each row's workspace and member for its icon, which a
  // pushed row lacks, so a new notification refetches instead of inserting.
  if (event.type === 'created') {
    void qc.invalidateQueries({ queryKey: qk.notifications });
    void qc.invalidateQueries({ queryKey: qk.notificationUnread });
    return;
  }
  if (event.type === 'removed') {
    const ids = new Set(event.ids ?? []);
    const current = qc.getQueryData<NotificationCache>(qk.notifications);
    if (current) {
      qc.setQueryData<NotificationCache>(qk.notifications, (cache) => {
        if (!cache) return cache;
        return {
          ...cache,
          pages: cache.pages.map((page) => ({
            ...page,
            items: page.items.filter((item) => !ids.has(item.id)),
          })),
        };
      });
    } else {
      void qc.invalidateQueries({ queryKey: qk.notifications });
    }
    void qc.invalidateQueries({ queryKey: qk.notificationUnread });
    return;
  }
  if (event.type === 'read') {
    const ids = new Set(event.ids ?? []);
    const current = qc.getQueryData<NotificationCache>(qk.notifications);
    if (current) {
      qc.setQueryData<NotificationCache>(qk.notifications, (cache) => {
        if (!cache) return cache;
        return {
          ...cache,
          pages: cache.pages.map((page) => ({
            ...page,
            items: page.items.map((item) =>
              ids.has(item.id)
                ? { ...item, readAt: item.readAt ?? new Date().toISOString() }
                : item
            ),
          })),
        };
      });
    } else {
      void qc.invalidateQueries({ queryKey: qk.notifications });
    }
    void qc.invalidateQueries({ queryKey: qk.notificationUnread });
  }
}

const isConversationList = (query: { queryKey: QueryKey }) =>
  query.queryKey.includes('conversations');

/** A cached conversation list: its pages as fetched. */
export type ConversationCache = InfiniteData<ConversationPage, string>;

/** A cached conversation list with each row rewritten. */
export const mapConversations = (
  cache: ConversationCache,
  rewrite: (conversation: Conversation) => Conversation
): ConversationCache => ({
  ...cache,
  pages: cache.pages.map((page) => ({
    ...page,
    items: page.items.map(rewrite),
  })),
});

/** Marks a conversation running, or not, in every cached conversation list;
 * one no list holds yet (a turn just started elsewhere) refetches them. */
function applyChatTurn(
  qc: QueryClient,
  conversationId: string,
  status: ChatStatus
) {
  let listed = false;
  qc.setQueriesData<ConversationCache>(
    { predicate: isConversationList },
    (cache) =>
      cache &&
      mapConversations(cache, (conversation) => {
        if (conversation.id !== conversationId) return conversation;
        listed = true;
        return { ...conversation, running: status === 'streaming' };
      })
  );
  if (!listed && status === 'streaming')
    void qc.invalidateQueries({ predicate: isConversationList });
}

/** The workspace a notification says the person was removed from or given
 * another role in. */
function accessChangedIn(event: NotificationStreamEvent): string | undefined {
  if (event.type !== 'created') return;
  const { notification } = event;
  if (
    notification?.kind !== 'workspace_member_removed' &&
    notification?.kind !== 'workspace_role_changed'
  )
    return;
  const { data } = notification;
  if (typeof data !== 'object' || data === null || !('workspaceId' in data))
    return;
  return typeof data.workspaceId === 'string' ? data.workspaceId : undefined;
}

/** Reads the open workspace again after the person's access to it changed
 * (Epo 2026-11-20). Still readable (another role, or removed from a public or
 * redeemed link workspace): its lists too, so items hidden from them go.
 * Refused: the page shows the workspace unavailable (`WorkspaceOpen` on a
 * missing read), and `lost` runs. True when refused. */
async function recheckWorkspace(
  qc: QueryClient,
  wsId: string,
  lost: () => void
): Promise<boolean> {
  try {
    await qc.fetchQuery({ ...workspaceQuery(wsId), staleTime: 0 });
  } catch (error) {
    if (!isMissing(error)) return false;
    lost();
    return true;
  }
  // Everything under the workspace but its row, just read.
  void qc.invalidateQueries({
    predicate: ({ queryKey }) => queryKey.length > 2,
    queryKey: qk.workspace(wsId),
  });
  void qc.invalidateQueries({ queryKey: [...qk.canvases, wsId] });
  // Its items' reads: an open one says what this person may do with it now
  // (a quiz or set raised again edits, Q642 C).
  void qc.invalidateQueries({
    predicate: ({ queryKey, state }) =>
      queryKey.length === 2 &&
      (state.data as Material | undefined)?.workspaceId === wsId,
    queryKey: ['material'],
  });
  return false;
}

/** The one SSE connection a signed-in tab holds: notifications always, plus
 * ingest progress and tree changes for the workspace being viewed. Redis
 * Pub/Sub and Postgres NOTIFY replay nothing, so every connect refetches the
 * lists the stream feeds (`reconcile`); while disconnected there is no
 * polling, only the banner and a backoff reconnect. Under MSW (the dev mock has no event
 * stream) it hears the mock's notification and ingest events instead, and
 * nothing connects or is refused. */
export function useEventStream(wsId: string) {
  const qc = useQueryClient();
  useEffect(() => {
    // The workspace refused this person: the stream goes on without it.
    let refused = false;
    // It worked on this page: a read of it answered while the page was open
    // (or in the seconds before: a hover's preload, the route's loader), or
    // the stream connected with it. Only then is losing it news; one opened
    // unavailable, a restored or older row shown meanwhile, says nothing more.
    const workspaceHash = hashKey(qk.workspace(wsId));
    let shown = freshAnswer(qc.getQueryCache().get(workspaceHash));
    let told = false;
    const lost = () => {
      if (told || !shown) return;
      told = true;
      toastAccessLost();
    };
    const unwatch = wsId
      ? qc.getQueryCache().subscribe((event) => {
          if (
            event.type === 'updated' &&
            event.action.type === 'success' &&
            !event.action.manual &&
            event.query.queryHash === workspaceHash
          )
            shown = true;
        })
      : () => undefined;
    const followAccess = (event: NotificationStreamEvent) => {
      if (!wsId || accessChangedIn(event) !== wsId) return;
      void recheckWorkspace(qc, wsId, lost).then((gone) => {
        if (gone) refused = true;
      });
    };
    if (USE_MSW) {
      // The mock's stand-in for the stream, for what a mock run reports. An
      // ingest event names its workspace as the worker's does, and reaches
      // the tab viewing that workspace.
      const heard = (event: Event) => {
        const { detail } = event as CustomEvent<
          NotificationStreamEvent | (IngestEvent & { workspaceId: string })
        >;
        if (!('workspaceId' in detail)) {
          applyNotificationEvent(qc, detail);
          followAccess(detail);
        } else if (detail.workspaceId === wsId)
          applyIngestEvent(qc, wsId, detail);
      };
      window.addEventListener('capy:mock-stream', heard);
      return () => {
        unwatch();
        window.removeEventListener('capy:mock-stream', heard);
      };
    }
    let stopped = false;
    let controller: AbortController | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const treeTimers: Partial<
      Record<'files' | 'materials', ReturnType<typeof setTimeout>>
    > = {};

    /** The lists this stream feeds, read again once it is open, as it
     * replays nothing missed. Every one, the page's own reads included: a
     * change made while it connected (a card saved as the page comes back
     * from Stripe) shows only through this read (Epo 2026-11-28, Q918). */
    const reconcile = (streamWs: string) => {
      const keys: QueryKey[] = [
        qk.notifications,
        qk.notificationUnread,
        qk.billing,
        qk.todo,
        // Standalone files' ingest events ride the notifications.
        qk.ownedFilesRoot,
      ];
      if (streamWs) {
        keys.push(qk.files(wsId), qk.materials(wsId), qk.topics(wsId));
      }
      // One call, so a query under two keys (the unread count, under the
      // notifications) is read once.
      // A read in flight is sent again, as it may predate the subscription;
      // a first read, once it lands.
      const filters: QueryFilters = {
        predicate: (query) =>
          // The running marks, whose events this stream carries.
          isConversationList(query) ||
          keys.some((queryKey) => matchQuery({ queryKey }, query)),
        type: 'active',
      };
      void qc.refetchQueries(filters);
      readAgainOnLanding(qc, filters);
    };
    // One ingest raises several tree events seconds apart and a bulk write
    // raises one per transaction, so a trailing debounce per kind collapses a
    // burst into one refetch. Topics ride along: a row that arrives in a
    // topic this tab has not loaded would otherwise render nowhere. A
    // hidden tab only marks the lists stale; refetch-on-focus reads them when
    // it comes back. A canvas's changes come as `materials` (migration 0189).
    const refetchTree = (kind: 'files' | 'materials') => {
      const keys: QueryKey[] =
        kind === 'files'
          ? [qk.files(wsId), qk.topics(wsId)]
          : [qk.materials(wsId), qk.topics(wsId), [...qk.canvases, wsId]];
      for (const queryKey of keys) {
        void qc.invalidateQueries({
          queryKey,
          refetchType: focusManager.isFocused() ? 'active' : 'none',
        });
      }
    };
    const handle = (event: StreamEvent) => {
      switch (event.name) {
        case 'notification':
          applyNotificationEvent(qc, event.data);
          followAccess(event.data);
          return;
        case 'ingest':
          applyIngestEvent(qc, wsId, event.data);
          return;
        case 'tree': {
          const { kind } = event.data;
          clearTimeout(treeTimers[kind]);
          treeTimers[kind] = setTimeout(() => refetchTree(kind), 300);
        }
      }
    };
    const connect = async () => {
      if (stopped) return;
      controller = new AbortController();
      const streamWs = refused ? '' : wsId;
      let clean = false;
      try {
        await readEventStream(streamWs, handle, controller.signal, () => {
          // The backoff grew, so this is the way back from a fault (a redeploy,
          // a dropped network): retry the reads that failed meanwhile too.
          if (delay > 1000)
            void qc.refetchQueries({
              predicate: (query) => query.state.status === 'error',
              type: 'active',
            });
          delay = 1000;
          if (streamWs) shown = true;
          reconcile(streamWs);
        });
        clean = true;
      } catch (error) {
        // The workspace refused this person (removed, or opened without
        // access): no fault, so no backoff, and notifications go on without it.
        if (
          streamWs &&
          isApiError(error) &&
          (error.status === 404 || error.status === 403)
        ) {
          refused = true;
          clean = true;
          void recheckWorkspace(qc, wsId, lost);
        }
      }
      if (stopped) return;
      // A clean end is the server's bounded stream lifetime or a fanout
      // eviction, not a fault: reconnect at once rather than backing off. A
      // drop shows nowhere (Epo 2026-12-03): Safari cuts the stream the moment
      // the tab starts leaving, and the reconnect reads its lists again anyway.
      retryTimer = setTimeout(connect, clean ? 1000 : delay);
      if (!clean) delay = Math.min(delay * 2, 30_000);
    };
    void connect();

    return () => {
      stopped = true;
      unwatch();
      controller?.abort();
      if (retryTimer) clearTimeout(retryTimer);
      for (const timer of Object.values(treeTimers)) clearTimeout(timer);
    };
  }, [wsId, qc]);
}

export function useMarkNotificationRead() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (id: string) => api.post<void>(`/notifications/${id}/read`),
    onSuccess: (_data, id) => {
      applyNotificationEvent(qc, { ids: [id], type: 'read' });
    },
  });
}

export function useMarkNotificationsRead() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: () => api.post<void>('/notifications/read'),
    onSuccess: () => {
      const ids =
        qc
          .getQueryData<NotificationCache>(qk.notifications)
          ?.pages.flatMap((page) => page.items.map((n) => n.id)) ?? [];
      applyNotificationEvent(qc, { ids, type: 'read' });
    },
  });
}

export const notificationPrefsQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<NotificationPrefs>('/notification-prefs'),
    queryKey: qk.notificationPrefs,
  });
export const useNotificationPrefs = (options?: QueryUiOptions) =>
  useQuery({ ...notificationPrefsQuery(), meta: queryMeta(options) });

export function useSetNotificationPrefs() {
  const qc = useQueryClient();
  const queue = useRef(Promise.resolve());
  return useMutation({
    mutationFn: (prefs: NotificationPrefs) => {
      const request = queue.current.then(() =>
        api.patch<NotificationPrefs>('/notification-prefs', prefs)
      );
      queue.current = request.then(
        () => undefined,
        () => undefined
      );
      return request;
    },
    mutationKey: qk.notificationPrefs,
    // Each save carries the whole set, built from this cache, so a quick
    // second toggle keeps the first.
    onMutate: async (prefs) => {
      await qc.cancelQueries({ queryKey: qk.notificationPrefs });
      qc.setQueryData(qk.notificationPrefs, prefs);
    },
    onSettled: () =>
      refetchIfLast(qc, qk.notificationPrefs, () =>
        qc.invalidateQueries({ queryKey: qk.notificationPrefs })
      ),
  });
}

/** Saves the whole preferences object; changes queue so a fast second
 * change cannot land before the first. */
export function useSetStudyPreferences() {
  const qc = useQueryClient();
  const queue = useRef(Promise.resolve());
  return useMutation({
    mutationFn: (prefs: StudyPreferences) => {
      const request = queue.current.then(() =>
        api.patch<void>('/me/study-preferences', prefs)
      );
      queue.current = request.then(
        () => undefined,
        () => undefined
      );
      return request;
    },
    mutationKey: qk.me,
    onMutate: async (prefs) => {
      await qc.cancelQueries({ queryKey: qk.me });
      qc.setQueryData<User>(qk.me, (me) =>
        me ? { ...me, studyPreferences: prefs } : me
      );
    },
    onSettled: () =>
      refetchIfLast(qc, qk.me, () => qc.invalidateQueries({ queryKey: qk.me })),
  });
}

/** Saves the Settings → Chat choices, shown at once through the me cache. */
export function useSetChatPrefs() {
  const qc = useQueryClient();
  const queue = useRef(Promise.resolve());
  return useMutation({
    mutationFn: (prefs: ChatPrefs) => {
      const request = queue.current.then(() =>
        api.patch<void>('/me/chat', prefs)
      );
      queue.current = request.then(
        () => undefined,
        () => undefined
      );
      return request;
    },
    mutationKey: qk.me,
    onMutate: async ({ sendKey, steps }) => {
      await qc.cancelQueries({ queryKey: qk.me });
      qc.setQueryData<User>(qk.me, (me) =>
        me
          ? {
              ...me,
              chatSendKey: sendKey ?? me.chatSendKey,
              chatSteps: steps ?? me.chatSteps,
            }
          : me
      );
    },
    onSettled: () =>
      refetchIfLast(qc, qk.me, () => qc.invalidateQueries({ queryKey: qk.me })),
  });
}

/** Sync in the Theme drawer: stores this device's look on the account; the
 * server then tells the user's other tabs and devices to adopt it. */
export function useSyncCustomization() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (customization: Customization) =>
      api.put<void>('/me/customization', customization),
    onSuccess: (_, customization) =>
      qc.setQueryData<User>(qk.me, (me) =>
        me ? { ...me, customization } : me
      ),
  });
}

export function useUpdateMe(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (body: UpdateMeReq) => api.patch<User>('/me', body),
    onSuccess: (user) => qc.setQueryData(qk.me, user),
  });
}

export function useSetLocale() {
  const qc = useQueryClient();
  const queue = useRef(Promise.resolve());
  return useMutation({
    mutationFn: (locale: 'en' | 'zh') => {
      const request = queue.current.then(() =>
        api.patch<void>('/me/locale', { locale })
      );
      queue.current = request.then(
        () => undefined,
        () => undefined
      );
      return request;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.me }),
  });
}

export const billingQuery = () =>
  queryOptions({
    queryFn: () => api.get<BillingInfo>('/billing'),
    queryKey: qk.billing,
  });
/** Kept current by the event stream's `billing` events (useEventStream). */
export const useBilling = (options?: QueryUiOptions) =>
  useQuery({ ...billingQuery(), meta: queryMeta(options) });

export const usageQuery = () =>
  queryOptions({
    queryFn: () => api.get<UsageReport>('/usage'),
    queryKey: qk.usage,
  });
export const useUsage = (options?: QueryUiOptions) =>
  useQuery({ ...usageQuery(), meta: queryMeta(options) });

/** Detailed usage: this actor's ledger rows, newest first unless sorted, one
 * page per fetch. Secondary query, so the tab renders its own error state. */
export const useUsageEvents = (params: UsageEventParams = {}) =>
  useInfiniteQuery({
    getNextPageParam: (last: UsageEventPage) => last.next || undefined,
    initialPageParam: '',
    meta: { errorBoundary: false },
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }) =>
      api.get<UsageEventPage>(
        `/usage/events${listSearch({ before: pageParam, dir: params.dir, sort: params.sort }, '')}`
      ),
    queryKey: qk.usageEvents(params),
  });

/** Stripe invoices, read live by the gateway. Secondary query. */
export const useInvoices = () =>
  useQuery({
    meta: { errorBoundary: false },
    queryFn: () => api.get<InvoiceList>('/billing/invoices'),
    queryKey: qk.invoices,
  });

export function useBillingCheckout() {
  return useMutation({
    mutationFn: (planTier: BillingCheckoutReq['planTier']) =>
      api.post<URLResp>('/billing/checkout', { planTier }),
  });
}

/** Starts a credit top-up: hosted Checkout in the same tab. */
export function useTopUp() {
  return useMutation({
    meta: { errorToast: false },
    mutationFn: async (amountCents: TopUpReq['amountCents']) => {
      const { url } = await api.post<URLResp>('/billing/top-up', {
        amountCents,
      });
      window.location.href = url;
    },
  });
}

/** Saves the auto-reload card through hosted Checkout in setup mode. */
export function usePaymentMethodCheckout() {
  return useMutation({
    mutationFn: async () => {
      const { url } = await api.post<URLResp>('/billing/payment-method');
      window.location.href = url;
    },
  });
}

/** Shows a credit setting at once; billing saves share qk.billing so only
 * the last to settle refetches, and stream refetches wait for them. */
async function setCreditSettings(
  qc: QueryClient,
  patch: Partial<BillingInfo['creditSettings']>
) {
  await qc.cancelQueries({ queryKey: qk.billing });
  qc.setQueryData<BillingInfo>(qk.billing, (billing) =>
    billing
      ? { ...billing, creditSettings: { ...billing.creditSettings, ...patch } }
      : billing
  );
}

const refetchBillingIfLast = (qc: QueryClient) =>
  refetchIfLast(qc, qk.billing, () =>
    qc.invalidateQueries({ queryKey: qk.billing })
  );

export function useSetAutoReload() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AutoReloadReq) =>
      api.put<AutoReloadResp>('/billing/auto-reload', body),
    mutationKey: qk.billing,
    onMutate: (body) =>
      setCreditSettings(qc, {
        autoReload: body.enabled,
        reloadAmountCents: body.amountCents,
        reloadThresholdMicros: body.thresholdCredits * 1_000_000,
      }),
    onSettled: () => refetchBillingIfLast(qc),
  });
}

export function useSetSpendingLimit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (limitCents: SpendingLimitReq['limitCents']) =>
      api.put<void>('/billing/spending-limit', { limitCents }),
    mutationKey: qk.billing,
    onMutate: (limitCents) =>
      setCreditSettings(qc, { spendingLimitCents: limitCents || undefined }),
    onSettled: () => refetchBillingIfLast(qc),
  });
}

export function useBillingPortal() {
  return useMutation({
    mutationFn: async () => {
      const { url } = await api.post<URLResp>('/billing/portal');
      window.location.href = url;
    },
  });
}

/** Opens the portal on the live subscription's cancel screen; cancelling
 * stops Stripe retrying a failed plan invoice. */
export function useBillingPortalCancel() {
  return useMutation({
    mutationFn: async () => {
      const { url } = await api.post<URLResp>(
        '/billing/portal/cancel-subscription'
      );
      window.location.href = url;
    },
  });
}

/** Voids the reloads Stripe is retrying; auto-reload stays on. */
export function useCancelReloadRetry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<void>('/billing/auto-reload/cancel-retry'),
    mutationKey: qk.billing,
    onSettled: () => refetchBillingIfLast(qc),
  });
}

export const integrationsQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<IntegrationsStatus>('/integrations'),
    queryKey: qk.integrations,
  });
export const useIntegrations = (options?: QueryUiOptions) =>
  useQuery({ ...integrationsQuery(), meta: queryMeta(options) });

/** Where a destination's source routes live: a workspace's, or the unscoped
 * ones for a standalone file (no workspace). */
export const sourcesPath = (workspaceId: string | null) =>
  workspaceId ? `/workspaces/${workspaceId}/sources` : '/sources';

export function useImportSources(
  workspaceId: string | null,
  options?: MutationUiOptions
) {
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (body: {
      /** The submission and its picked-item count; one notification for all. */
      batchId: string;
      batchTotal: number;
      topicId?: string | null;
      topicName?: string | null;
      driveIds?: string[];
      fileIds: string[];
      /** The files start hidden from members; a workspace import only. */
      hidden?: boolean;
      parseMode?: 'fast' | 'none';
      provider: 'google' | 'microsoft';
      requestId?: string;
      signal?: AbortSignal;
    }) => {
      const { signal, topicId, topicName, hidden, ...request } = body;
      return api.post<unknown>(
        `${sourcesPath(workspaceId)}/import`,
        // A standalone file has no topic or members.
        workspaceId
          ? { ...request, hidden: hidden || undefined, topicId, topicName }
          : request,
        { signal }
      );
    },
  });
}

export function useInspectSourceImports(
  workspaceId: string | null,
  options?: MutationUiOptions
) {
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (body: InspectSourceImportsReq) =>
      api.post<InspectSourceImportsResponse>(
        `${sourcesPath(workspaceId)}/import-inspect`,
        body
      ),
  });
}

/* ---------------- tags ---------------- */
/** The user's tag catalog for one kind — feeds the reuse-existing autocomplete.
 * Loaded once and filtered client-side (no per-keystroke request). */
export const tagsQuery = (kind = 'workspace') =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<Tag[]>(`/tags?kind=${encodeURIComponent(kind)}`),
    queryKey: qk.tags(kind),
  });
export const useTags = (kind = 'workspace', options?: QueryUiOptions) =>
  useQuery({ ...tagsQuery(kind), meta: queryMeta(options) });

/* ---------------- workspaces ---------------- */
export interface WorkspaceQuery {
  q?: string;
  sort?: string;
  /** One or more tag values. */
  tag?: string | string[];
}
export const workspacesQuery = (params: WorkspaceQuery = {}) => {
  const search = new URLSearchParams();
  if (params.q) search.set('q', params.q);
  if (params.sort) search.set('sort', params.sort);
  const tags = Array.isArray(params.tag)
    ? params.tag
    : params.tag
      ? [params.tag]
      : [];
  if (tags.length) search.set('tag', tags.join(','));
  const qs = search.toString();
  return queryOptions({
    // A search is not kept: one entry per query typed.
    ...(params.q ? {} : persisted),
    queryFn: () => api.get<Workspace[]>(`/workspaces${qs ? `?${qs}` : ''}`),
    queryKey: qk.workspaces(params),
  });
};
export const useWorkspaces = (
  params: WorkspaceQuery = {},
  options?: QueryUiOptions
) => useQuery({ ...workspacesQuery(params), meta: queryMeta(options) });

export const workspaceQuery = (id: string) =>
  queryOptions({
    ...persisted,
    enabled: !!id,
    queryFn: () => api.get<Workspace>(`/workspaces/${id}`),
    queryKey: qk.workspace(id),
  });
export const useWorkspace = (id: string, options?: QueryUiOptions) =>
  useQuery({ ...workspaceQuery(id), meta: queryMeta(options) });

export const workspaceStatsQuery = (id: string) =>
  queryOptions({
    enabled: !!id,
    queryFn: () => api.get<WorkspaceStats>(`/workspaces/${id}/stats`),
    queryKey: qk.workspaceStats(id),
    // Processing reports nothing live, so the Indexing tab polls while a
    // file or note change is queued or processing.
    refetchInterval: (query) =>
      [
        ...(query.state.data?.fileChanges ?? []),
        ...(query.state.data?.noteChanges ?? []),
      ].some(
        (change) => change.state === 'queued' || change.state === 'processing'
      )
        ? 3000
        : false,
  });
export const useWorkspaceStats = (id: string, options?: QueryUiOptions) =>
  useQuery({ ...workspaceStatsQuery(id), meta: queryMeta(options) });

/** Workspace settings → Agent activity: every outside agent's MCP call in the
 * workspace, newest first, kept 30 days; the owner's alone. `filters` narrow
 * it on the server to one member or one app. */
export const useWorkspaceMCPCalls = (
  wsId: string,
  filters: MCPCallFilters,
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    enabled: wsId !== '',
    getNextPageParam: (page: MCPWorkspaceCallPage) =>
      page.nextCursor || undefined,
    initialPageParam: '',
    meta: queryMeta(options),
    queryFn: ({ pageParam }) =>
      api.get<MCPWorkspaceCallPage>(
        `/workspaces/${wsId}/mcp-calls${listSearch(filters, pageParam)}`
      ),
    queryKey: qk.workspaceMCPCalls(wsId, filters),
    select: (data) => data.pages.flatMap((page) => page.items),
  });

/** Agent activity's Member and App options: everyone and every app with a
 * call in the workspace in the last 30 days; the owner's alone. */
export const useWorkspaceMCPCallFilters = (
  wsId: string,
  options?: QueryUiOptions
) =>
  useQuery({
    meta: queryMeta(options),
    queryFn: () =>
      api.get<MCPCallFilterOptions>(`/workspaces/${wsId}/mcp-calls/filters`),
    queryKey: qk.workspaceMCPCallFilters(wsId),
  });

/** Settings → Connected apps → Recent activity: the caller's own calls
 * through the app of one of their connections, across every connection of
 * theirs to it (a reconnect keeps the history), in every workspace and
 * outside them, newest first, kept 30 days. */
export const useMCPConnectionCalls = (
  connectionId: string,
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    getNextPageParam: (page: MCPWorkspaceCallPage) =>
      page.nextCursor || undefined,
    initialPageParam: '',
    meta: queryMeta(options),
    queryFn: ({ pageParam }) =>
      api.get<MCPWorkspaceCallPage>(
        `/mcp-connections/${encodeURIComponent(connectionId)}/calls${listSearch({}, pageParam)}`
      ),
    queryKey: qk.mcpConnectionCalls(connectionId),
    select: (data) => data.pages.flatMap((page) => page.items),
  });

/** Settings → Connected apps: the address to add in an agent app (none where
 * the deployment serves no MCP) and the outside agents connected to the
 * account, newest first, revoked and lapsed ones included. */
export const useMCPConnections = (options?: QueryUiOptions) =>
  useQuery({
    meta: queryMeta(options),
    queryFn: () => api.get<MCPConnectionList>('/mcp-connections'),
    queryKey: qk.mcpConnections,
  });

/** Revoke refuses the app's next call; Reconnect starts a new connection for
 * a revoked or lapsed app. Either way the list refetches. */
export function useMCPConnectionAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      action,
      id,
    }: {
      action: 'revoke' | 'reconnect';
      id: string;
    }) =>
      api.post<MCPConnection>(
        `/mcp-connections/${encodeURIComponent(id)}/${action}`
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.mcpConnections }),
  });
}

export function useCreateWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateWorkspaceReq) =>
      api.post<Workspace>('/workspaces', body),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['workspaces'] }),
        qc.invalidateQueries({ queryKey: ['tags'] }),
      ]);
    },
  });
}
export function useUpdateWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateWorkspaceReq & { id: string }) =>
      api.patch<Workspace>(`/workspaces/${id}`, body),
    onSuccess: async (workspace, v) => {
      qc.setQueryData(qk.workspace(v.id), workspace);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['workspaces'] }),
        qc.invalidateQueries({ queryKey: qk.workspace(v.id) }),
        qc.invalidateQueries({ queryKey: qk.todo }),
        qc.invalidateQueries({ queryKey: ['tags'] }),
        qc.invalidateQueries({ queryKey: qk.learningOverview }),
        // A public workspace's card on Explore shows its name and cover.
        qc.invalidateQueries({ queryKey: qk.exploreAll }),
      ]);
    },
  });
}
export function useUpdateWorkspaceSharing() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: ({ id, ...body }: UpdateWorkspaceSharingReq & { id: string }) =>
      api.patch<Workspace>(`/workspaces/${id}/sharing`, body),
    // Await invalidation so mutateAsync (and ShareDialog's savingField) stay
    // pending until active workspace queries finish refetching.
    onSuccess: async (_d, v) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['workspaces'] }),
        qc.invalidateQueries({ queryKey: qk.workspace(v.id) }),
        qc.invalidateQueries({ queryKey: qk.todo }),
        // Public or not decides whether Explore lists it and its quizzes.
        qc.invalidateQueries({ queryKey: qk.exploreAll }),
      ]);
    },
  });
}
export function useDeleteWorkspace(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (id: string) => api.del<void>(`/workspaces/${id}`),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['workspaces'] }),
        qc.invalidateQueries({ queryKey: qk.todo }),
      ]),
  });
}

/** The lists a visit moves: workspaces always (the recent order), and To do,
 * the Member file and material lists and search when a visitor's workspace
 * joins or leaves them (every mutation marks Recent stale, queryClient.ts). A
 * member's open moves nothing in To do: it is only marked stale, so its page
 * reads it again when opened, not the workspace just opened (Q910). */
function invalidateVisitLists(qc: QueryClient, visitor: boolean) {
  void qc.invalidateQueries({ queryKey: ['workspaces'] });
  void qc.invalidateQueries({
    queryKey: qk.todo,
    refetchType: visitor ? 'active' : 'none',
  });
  if (!visitor) return;
  // The owned files' root holds the Files page's list too.
  void qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
  void qc.invalidateQueries({ queryKey: qk.ownedMaterialsRoot });
  void qc.invalidateQueries({ queryKey: ['search'] });
}

/** Notes an open of the workspace page, at most once per workspace per
 * `OPEN_WINDOW_MS` from this browser (the server holds the same window). A
 * visitor's open always sends: Forget on another device leaves this browser's
 * window standing, and such opens are rare. Nothing to report: a failed send
 * is dropped, so the next open sends again. */
export function useVisitWorkspace() {
  const qc = useQueryClient();
  const { mutate } = useMutation({
    meta: { errorToast: false },
    mutationFn: ({ id }: { id: string; visitor: boolean }) =>
      api.post<void>(`/workspaces/${id}/visit`),
    onError: (_error, { id }) => dropOpen(`workspace:${id}`),
    onSuccess: (_data, { visitor }) => invalidateVisitLists(qc, visitor),
  });
  return useCallback(
    (visit: { id: string; visitor: boolean }) => {
      if (takeOpen(`workspace:${visit.id}`) || visit.visitor) mutate(visit);
    },
    [mutate]
  );
}

/** Forget: a workspace the caller reaches only as a visitor leaves their
 * lists until they open it again. */
export function useForgetWorkspace() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/workspaces/${id}/visit`),
    onSuccess: (_data, id) => {
      dropOpen(`workspace:${id}`);
      invalidateVisitLists(qc, true);
    },
  });
}

/** How many opens Recent Files reads. */
export const RECENT_LIMIT = 20;

/** The dashboard's Recent Files: the caller's
 * newest opened (or created) files and materials they can still open, in
 * open order, from any device. */
export const recentQuery = () =>
  queryOptions({
    queryFn: () => api.get<RecentPage>(`/recent?limit=${RECENT_LIMIT}`),
    queryKey: qk.recent,
    ...persisted,
  });

/** Notes an open of a file or material in the centre pane, at most once per
 * item per `OPEN_WINDOW_MS` from this browser (the server holds the same
 * window). Nothing to report: a failed send is dropped, so the next open
 * sends again. */
export function useRecordOpen() {
  const { mutate } = useMutation({
    meta: { errorToast: false },
    mutationFn: ({ kind, id }: { kind: 'file' | 'material'; id: string }) =>
      api.post<void>(`/${kind === 'file' ? 'files' : 'materials'}/${id}/open`),
    onError: (_error, { kind, id }) => dropOpen(`${kind}:${id}` as OpenKey),
  });
  return useCallback(
    (open: { kind: 'file' | 'material'; id: string }) => {
      if (takeOpen(`${open.kind}:${open.id}`)) mutate(open);
    },
    [mutate]
  );
}

/* ---------------- topics & files ---------------- */
/** A presigned pair is read once, at fetch time, by whichever consumer mounts
 * it: nothing tracks expiresAt, nothing invalidates it, and neither focus nor
 * reconnect refetches, so a mounted view never sees a changed URL. gcTime 0
 * drops the pair on unmount so a reopen never renders a cached URL that may
 * have expired. */
export const fileLinksQuery = (
  fileId: string,
  consumer: 'view' | 'preview' = 'view'
) =>
  queryOptions({
    enabled: !!fileId,
    gcTime: 0,
    queryFn: () =>
      api.get<FileLinks>(`/files/${encodeURIComponent(fileId)}/links`),
    queryKey: qk.fileLinks(fileId, consumer),
    refetchOnReconnect: false,
  });
/** `read` replaces the read: a file's view takes the one its route started. */
export const useFileLinks = (
  fileId: string,
  options?: QueryUiOptions,
  read?: () => Promise<FileLinks>
) =>
  useQuery({
    ...fileLinksQuery(fileId),
    ...(read && { queryFn: read }),
    meta: queryMeta(options),
  });
/** The film a deck's slide link plays (Epo 2026-12-22): its copy in the
 * deck's own place, else the link. Asked again on each film click (kept by no
 * cache, so a copy a clone just made plays) and not retried: a failed read
 * plays the link. */
export const useSlideFilm = (
  deckId: string,
  linkId: string,
  options?: QueryUiOptions
) =>
  useQuery({
    enabled: !!deckId && !!linkId,
    gcTime: 0,
    meta: queryMeta(options),
    queryFn: () =>
      api.get<SlideFilmTarget>(
        `/files/${encodeURIComponent(deckId)}/films/${encodeURIComponent(linkId)}`
      ),
    queryKey: qk.slideFilm(deckId, linkId),
    retry: false,
    staleTime: 0,
  });
export const sourceUploadPolicyQuery = (wsId?: string) =>
  queryOptions({
    queryFn: () =>
      api.get<SourceUploadPolicy>(
        wsId
          ? `/source-upload-policy?workspaceId=${encodeURIComponent(wsId)}`
          : '/source-upload-policy'
      ),
    queryKey: qk.sourceUploadPolicy(wsId),
  });
export const useSourceUploadPolicy = (
  wsId?: string,
  options?: QueryUiOptions
) => useQuery({ ...sourceUploadPolicyQuery(wsId), meta: queryMeta(options) });

export const topicsQuery = (wsId: string) =>
  queryOptions({
    ...persisted,
    enabled: !!wsId,
    queryFn: () => api.get<Topic[]>(`/workspaces/${wsId}/topics`),
    queryKey: qk.topics(wsId),
  });
export const useTopics = (wsId: string, options?: QueryUiOptions) =>
  useQuery({
    ...topicsQuery(wsId),
    meta: queryMeta(options),
    refetchOnWindowFocus: true,
  });

export const filesQuery = (wsId: string) =>
  queryOptions({
    ...persisted,
    enabled: !!wsId,
    queryFn: async ({ client }) => {
      const files = await api.get<SourceFile[]>(`/workspaces/${wsId}/files`);
      // `ingestPct` lives only in this cache (stream events patch it in), so
      // carry it over for rows still ingesting or a list read mid-ingest
      // would snap the progress bar back to zero.
      const previous = new Map(
        client
          .getQueryData<SourceFile[]>(qk.files(wsId))
          ?.map((file) => [file.id, file.ingestPct])
      );
      for (const file of files) {
        const ingesting =
          file.status === 'pending' || file.status === 'processing';
        if (ingesting) file.ingestPct = previous.get(file.id);
        const queryKey = qk.file(file.id);
        const cached = client.getQueryData<SourceFile>(queryKey);
        if (!cached) continue;
        // A terminal event may have been missed before subscribing or while
        // disconnected. Refresh the body too when a list read finds completion.
        const finished =
          !ingesting &&
          (cached.status === 'pending' || cached.status === 'processing');
        // A legacy Office file's conversion renamed it, with the parse of the
        // new file still to come: the open file reads its new name now.
        const converted =
          !!legacyOfficeTarget(cached.name) && cached.name !== file.name;
        const displayChanged =
          file.kind === 'film' &&
          (cached.filmDisplay?.transparent !== file.filmDisplay?.transparent ||
            cached.filmDisplay?.hideControls !==
              file.filmDisplay?.hideControls);
        if (finished || displayChanged)
          void client.invalidateQueries({ queryKey });
        // The ingest event that follows the swap may be rereading it already.
        else if (converted)
          void client.invalidateQueries({ queryKey }, { cancelRefetch: false });
      }
      return files;
    },
    queryKey: qk.files(wsId),
  });
export const useFiles = (wsId: string, options?: QueryUiOptions) =>
  useQuery({
    ...filesQuery(wsId),
    meta: queryMeta(options),
    refetchOnWindowFocus: true,
  });

/** A Make a quiz run's row: its status, the questions read so far, and at
 * the end its quiz or error. */
export const extractionQuery = (id: string) =>
  queryOptions({
    queryFn: () => api.get<Extraction>(`/extractions/${id}`),
    queryKey: qk.extraction(id),
  });

const EXTRACTION_POLL_MS = 3000;

/** Follows a run: the event stream says when it pauses or ends, and how far it has got
 * is only on the row, so it is read while running. */
export const useExtraction = (
  id: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    ...extractionQuery(id),
    enabled: options?.enabled,
    meta: queryMeta(options),
    refetchInterval: (query) =>
      query.state.data?.status === 'running' ? EXTRACTION_POLL_MS : false,
    // A run waiting on its starter shows their balance, which a top-up changes.
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

/** Starts a run; refusals are shown beside the page picker's button. */
export function useCreateExtraction(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (body: CreateExtractionReq) =>
      api.post<Extraction>(`/workspaces/${wsId}/extractions`, body),
    onSuccess: (run) => qc.setQueryData(qk.extraction(run.id), run),
  });
}

/** Sets a run waiting on its starter going with its first questions. */
export function useConfirmExtraction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (body: ConfirmExtractionReq) =>
      api.post<Extraction>(`/extractions/${id}/confirm`, body),
    onSuccess: (run) => qc.setQueryData(qk.extraction(run.id), run),
  });
}

/** Ends a run waiting on its starter. */
export function useCancelExtraction(id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: () => api.post<Extraction>(`/extractions/${id}/cancel`, {}),
    onSuccess: (run) => qc.setQueryData(qk.extraction(run.id), run),
  });
}

/** Who hears a run pause on its starter or end: the app's toast, set once at the start. */
let extractionEndListener: ((run: Extraction) => void) | undefined;
export function onExtractionEnd(listener: (run: Extraction) => void) {
  extractionEndListener = listener;
  return () => {
    if (extractionEndListener === listener) extractionEndListener = undefined;
  };
}

/** The empty viewer's quick-open grid: the workspace's four newest files and
 * materials with thumbnails and previews, for members and link readers alike. */
/** The workspace Dashboard's header and Activity (boards H1, H2). Its policy
 * rides the options, so a route prefetch that fails keeps it too. */
export const workspaceDashboardQuery = (wsId: string) =>
  queryOptions({
    meta: { errorBoundary: false },
    queryFn: () => api.get<WorkspaceDashboard>(`/workspaces/${wsId}/dashboard`),
    queryKey: qk.workspaceDashboard(wsId),
  });
export const useWorkspaceDashboard = (wsId: string) =>
  useQuery(workspaceDashboardQuery(wsId));

export const workspaceRecentQuery = (wsId: string) =>
  queryOptions({
    meta: { errorBoundary: false },
    queryFn: () => api.get<WorkspaceRecent>(`/workspaces/${wsId}/recent`),
    queryKey: qk.filesRecent(wsId),
  });
export const useWorkspaceRecent = (wsId: string) =>
  useQuery(workspaceRecentQuery(wsId));

export const fileQuery = (id: string | null) =>
  queryOptions({
    ...persisted,
    enabled: !!id,
    queryFn: () => api.get<SourceFile>(`/files/${id}`),
    queryKey: qk.file(id ?? ''),
    staleTime: 5000,
  });
export const useFile = (id: string | null, options?: QueryUiOptions) =>
  useQuery({ ...fileQuery(id), meta: queryMeta(options) });

/** Query string for the owner-scoped listings: comma-joined lists, blanks
 * dropped, the page cursor last. */
function listSearch(
  params: Record<string, string | readonly string[] | undefined>,
  cursor: string
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      if (value.length) search.set(key, value.join(','));
    } else if (typeof value === 'string' && value) {
      search.set(key, value);
    }
  }
  if (cursor) search.set('cursor', cursor);
  const query = search.toString();
  return query ? `?${query}` : '';
}

export const ownedFilesQuery = (params: FileListParams = {}) => ({
  getNextPageParam: (last: FilePage) => last.nextCursor || undefined,
  initialPageParam: '',
  queryFn: ({ pageParam }: { pageParam: string }) =>
    api.get<FilePage>(
      `/files${listSearch(
        {
          dir: params.dir,
          kind: params.kinds,
          location: params.locations,
          q: params.q,
          scope: params.scope,
          sort: params.sort,
          workspaceId: params.workspaceIds,
        },
        pageParam
      )}`
    ),
  queryKey: qk.ownedFiles(params),
});
/** Files of every workspace the caller owns, newest first by default. */
// The sorted and filtered lists keep showing the rows they have while a new
// sort or filter loads; only a list with nothing to show yet draws skeletons.
export const useOwnedFiles = (params: FileListParams = {}) =>
  useInfiniteQuery({
    ...ownedFilesQuery(params),
    placeholderData: keepPreviousData,
  });

/** The Files page's one list: files, handed-in submissions, blocks and
 * embedded images and audio, newest first by default (GET /api/items). */
export const itemsQuery = (params: ItemListParams = {}) => ({
  getNextPageParam: (last: ItemPage) => last.nextCursor || undefined,
  initialPageParam: '',
  queryFn: ({ pageParam }: { pageParam: string }) =>
    api.get<ItemPage>(
      `/items${listSearch(
        {
          dir: params.dir,
          kind: params.kinds,
          location: params.locations,
          q: params.q,
          scope: params.scope,
          sort: params.sort,
          workspaceId: params.workspaceIds,
        },
        pageParam
      )}`
    ),
  queryKey: qk.items(params),
});
// Nothing refreshes it when an editor adds an image, so each visit refetches.
export const useItems = (params: ItemListParams = {}) =>
  useInfiniteQuery({
    ...itemsQuery(params),
    placeholderData: keepPreviousData,
    staleTime: 0,
  });

/** Deletes one of them at once, wherever it sits: nothing restores it, and
 * its note shows it as removed by its uploader. A cover image's item then
 * shows its default look wherever its card is drawn. */
export function useDeleteEditorAsset() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ assetId }: Pick<EditorAssetItem, 'assetId' | 'purpose'>) =>
      api.del<void>(`/editor-assets/${encodeURIComponent(assetId)}`),
    onSuccess: (_d, { assetId, purpose }) => {
      dropPagedRows<Item>(
        qc,
        qk.itemsRoot,
        (row) => row.type === 'embed' && row.embed.assetId === assetId
      );
      invalidateItemLists(qc, qk.itemsRoot);
      invalidateItemLists(qc, qk.usage);
      // A bank question's film: its question reads that it is gone.
      if (purpose === 'film') qc.removeQueries({ queryKey: qk.file(assetId) });
      if (purpose === 'cover') {
        qc.invalidateQueries({ queryKey: ['workspaces'] });
        qc.invalidateQueries({ queryKey: ['item-banks'] });
        invalidateAllMaterials(qc);
        qc.invalidateQueries({ queryKey: qk.exploreAll });
      }
    },
  });
}

export function useUpdateFile(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateFileReq & { id: string }) =>
      api.patch<SourceFile>(`/files/${id}`, body),
    onSuccess: (file, changes) => {
      if (changes.filmDisplay) {
        // A quickly reopened preview needs the saved options before refetch.
        qc.setQueryData<SourceFile>(
          qk.file(file.id),
          (cached) => cached && { ...cached, filmDisplay: file.filmDisplay }
        );
      }
      qc.invalidateQueries({ queryKey: qk.files(wsId) });
      qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
      qc.invalidateQueries({ queryKey: qk.file(file.id) });
      qc.invalidateQueries({ queryKey: qk.topics(wsId) });
    },
  });
}
/** File a source under a topic (membership), or unfile it (topicId=null).
 * The API uses an empty-string sentinel to unfile; null maps to "". Optimistic:
 * patches the files cache, rolls back on error, reconciles topics on settle. */
export function useMoveFile(wsId: string) {
  const qc = useQueryClient();
  return useMutation<
    SourceFile,
    Error,
    { id: string; topicId: string | null },
    { prev?: SourceFile[] }
  >({
    meta: { errorToast: false },
    mutationFn: ({ id, topicId }: { id: string; topicId: string | null }) =>
      api.patch<SourceFile>(`/files/${id}`, { topicId: topicId ?? '' }),
    mutationKey: contentMutationKey(wsId),
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.files(wsId), ctx.prev);
    },
    onMutate: async ({ id, topicId }) => {
      await qc.cancelQueries({ queryKey: qk.files(wsId) });
      const prev = qc.getQueryData<SourceFile[]>(qk.files(wsId));
      qc.setQueryData<SourceFile[]>(qk.files(wsId), (list) =>
        list?.map((f) => (f.id === id ? { ...f, topicId } : f))
      );
      return { prev };
    },
    onSettled: () => refetchContentIfLast(qc, wsId),
  });
}
/** Move files into a workspace the caller edits (never out of one). `from`
 * holds the workspaces they leave, whose lists, topics and stats change too. */
export function useMoveFiles(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({ body }: { body: MoveFilesReq; from: string[] }) =>
      api.post<SourceFile[]>('/files/move', body),
    onSuccess: (files, { body, from }) => {
      for (const wsId of new Set([...from, body.workspaceId]))
        if (wsId) qc.invalidateQueries({ queryKey: qk.workspace(wsId) });
      for (const file of files)
        qc.invalidateQueries({ queryKey: qk.file(file.id) });
      qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
      qc.invalidateQueries({ queryKey: qk.recent });
    },
  });
}

/** What a mutation a bulk run may repeat changed: refetched now where shown,
 * or once at the run's end (holdListRefetches). */
function invalidateItemLists(qc: QueryClient, queryKey: QueryKey) {
  void invalidateItems(qc, { queryKey });
}

/** Drops a done item from every loaded page of a paged list, so it leaves at
 * once while the list's refetch waits for the end of a bulk run. */
function dropPagedRows<T>(
  qc: QueryClient,
  queryKey: QueryKey,
  gone: (row: T) => boolean
) {
  qc.setQueriesData<InfiniteData<{ items: T[] }>>({ queryKey }, (data) =>
    data?.pages
      ? {
          ...data,
          pages: data.pages.map((page) => ({
            ...page,
            items: page.items.filter((row) => !gone(row)),
          })),
        }
      : data
  );
}

function invalidateAfterFileDelete(qc: QueryClient, wsId: string) {
  for (const queryKey of [
    qk.files(wsId),
    qk.ownedFilesRoot,
    qk.topics(wsId),
    qk.workspaceStats(wsId),
    qk.trash(),
  ])
    invalidateItemLists(qc, queryKey);
}

/** Deleting a file moves it to the trash; the owner can restore it from
 * Files › Trash for 30 days. Its bytes stay charged until purged. */
export function useDeleteFile(wsId: string, options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (id: string) => api.del<void>(`/files/${id}`),
    onSuccess: () => invalidateAfterFileDelete(qc, wsId),
  });
}

const retryProcessingKey = (wsId: string | null) =>
  ['retryProcessing', wsId ?? ''] as const;

/** Process a failed file again on its stored bytes (owner only, charged like
 * automatic reprocessing); an old Office file that is not converted, failed
 * or ready, reruns its upload. The file list shows it pending once it lands. */
export function useRetryFileProcessing(wsId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, parseMode }: { id: string } & RetryProcessingReq) =>
      api.post<void>(`/files/${encodeURIComponent(id)}/retry-processing`, {
        parseMode,
      } satisfies RetryProcessingReq),
    mutationKey: retryProcessingKey(wsId),
    // Awaited, so the retry stays pending until the refetched list shows the
    // file out of `failed` (useRetryingFileIds).
    onSettled: (_data, _error, { id }) =>
      Promise.all([
        // The open file: its Convert screen turns to converting.
        qc.invalidateQueries({ queryKey: qk.file(id) }),
        ...(wsId
          ? [
              qc.invalidateQueries({ queryKey: qk.files(wsId) }),
              qc.invalidateQueries({ queryKey: qk.workspaceStats(wsId) }),
            ]
          : // A standalone file: the Files page's list.
            [qc.invalidateQueries({ queryKey: qk.ownedFilesRoot })]),
      ]),
  });
}

/** Files whose Retry processing is still running: the POST, then the list
 * refetch. Their Retry stays off, so no second click meets the queued job's
 * 409. */
export const useRetryingFileIds = (wsId: string | null) =>
  useMutationState({
    filters: { mutationKey: retryProcessingKey(wsId), status: 'pending' },
    select: (mutation) =>
      (mutation.state.variables as Pick<SourceFile, 'id'>).id,
  });

/** Where films the person manages are shown, read afresh each time a delete is
 * asked about: these films, or every film of a workspace, shown outside it. */
export const filmsShownInQuery = (
  films: { fileIds: string[] } | { workspaceId: string }
) =>
  queryOptions({
    gcTime: 0,
    // Offline the dialog that waits for it says so.
    networkMode: 'always',
    queryFn: () => api.post<FilmsShownIn>('/files/shown-in', films),
    queryKey: ['films', 'shown-in', films],
    staleTime: 0,
  });

/** Links films into an item the person edits, before its room saves them: a
 * film they manage then plays for whoever can open the item (Epo
 * 2026-12-24). A picker's is 'always': offline it says so at once. */
export const useLinkFilms = (networkMode?: 'always') =>
  useMutation({
    mutationFn: ({
      fileIds,
      materialId,
    }: {
      fileIds: string[];
      materialId: string;
    }) =>
      api.post<void>(`/materials/${encodeURIComponent(materialId)}/films`, {
        fileIds,
      }),
    networkMode,
  });

export function useDeleteOwnedFile() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: Pick<SourceFile, 'id' | 'workspaceId'>) =>
      api.del<void>(`/files/${id}`),
    onSuccess: (_data, file) => {
      dropPagedRows<Item>(
        qc,
        qk.itemsRoot,
        (row) => row.type === 'file' && row.file.id === file.id
      );
      invalidateAfterFileDelete(qc, file.workspaceId);
    },
  });
}

/** One chat Undo or Redo: each click is its own request (the key is not
 * reused across retries), and the server answers every request for a step it
 * reversed already with that receipt. An edit step sends the payload the browser kept;
 * the answer's payload (the next step's) is kept and the used one dropped,
 * whether or not the receipt is still on screen. Offline it fails at once;
 * nothing waits to be sent. */
export function useUndoEdit() {
  return useMutation({
    meta: { errorToast: false },
    mutationFn: ({
      operationId,
      payload,
    }: {
      operationId: string;
      payload?: UndoPayload;
    }) =>
      api.post<OperationReceipt>(`/chat/edit-operations/${operationId}/undo`, {
        payload,
        requestId: crypto.randomUUID(),
      } satisfies UndoEditReq),
    networkMode: 'always',
    onSuccess: (receipt, { operationId }) => {
      forgetUndoPayload(operationId);
      if (receipt.undoPayload) keepUndoPayloads([receipt.undoPayload]);
    },
  });
}

/* ---------------- trash ---------------- */

/** The Files page's Kind, Workspace and Location filters on its Trash and
 * Canvas tabs. */
export type ListFilterParams = {
  kinds?: string[];
  locations?: string[];
  workspaceIds?: string[];
};

/** A filter's query parameters, each left out when empty. */
function setListFilter(params: URLSearchParams, filter: ListFilterParams) {
  if (filter.kinds?.length) params.set('kind', filter.kinds.join(','));
  if (filter.workspaceIds?.length)
    params.set('workspaces', filter.workspaceIds.join(','));
  if (filter.locations?.length)
    params.set('location', filter.locations.join(','));
}

export const trashQuery = (wsId?: string, filter: ListFilterParams = {}) => ({
  getNextPageParam: (last: TrashPage) => last.nextCursor || undefined,
  initialPageParam: '',
  queryFn: ({ pageParam }: { pageParam: string }) => {
    const params = new URLSearchParams();
    if (wsId) params.set('workspaceId', wsId);
    setListFilter(params, filter);
    if (pageParam) params.set('cursor', pageParam);
    const query = params.toString();
    return api.get<TrashPage>(`/trash${query ? `?${query}` : ''}`);
  },
  queryKey: [...qk.trash(wsId), filter] as const,
});
/** Owner-scoped trash listing. Lazy: the Files page only loads it when the
 * Trash tab is open. Secondary query, so it renders its own error state. */
export const useTrash = (
  wsId: string | undefined,
  enabled: boolean,
  filter?: ListFilterParams
) =>
  useInfiniteQuery({
    ...trashQuery(wsId, filter),
    enabled,
    meta: { errorBoundary: false },
  });

/** What restore and purge name: one trash episode of an item. */
type TrashTarget = Pick<TrashItem, 'episodeId' | 'id' | 'kind' | 'workspaceId'>;

function invalidateAfterTrashChange(qc: QueryClient, item: TrashTarget) {
  dropPagedRows<TrashItem>(
    qc,
    qk.trash(),
    (row) =>
      row.kind === item.kind &&
      row.id === item.id &&
      row.episodeId === item.episodeId
  );
  for (const queryKey of [
    qk.trash(),
    // An item open from the Trash reopens live.
    item.kind === 'material' ? qk.material(item.id) : qk.file(item.id),
    qk.ownedMaterialsRoot,
    qk.ownedFilesRoot,
    qk.usage,
    ...(item.workspaceId
      ? [
          qk.files(item.workspaceId),
          qk.materials(item.workspaceId),
          qk.topics(item.workspaceId),
          qk.workspaceStats(item.workspaceId),
          qk.workspace(item.workspaceId),
        ]
      : []),
  ])
    invalidateItemLists(qc, queryKey);
}

/** Restore one trash episode. Each click is its own request; a second click
 * on the same episode is refused by the server's episode check, not replayed. */
export function useRestoreTrashed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (item: TrashTarget) =>
      api.post<OperationReceipt>(`/trash/${item.kind}/${item.id}/restore`, {
        episodeId: item.episodeId,
        requestId: crypto.randomUUID(),
      } satisfies TrashActionReq),
    onSuccess: (_receipt, item) => invalidateAfterTrashChange(qc, item),
  });
}

/** Permanently delete one trash episode. Irreversible. */
export function usePurgeTrashed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (item: TrashItem) =>
      api.del<OperationReceipt>(
        `/trash/${item.kind}/${item.id}?${new URLSearchParams({
          episodeId: item.episodeId,
          requestId: crypto.randomUUID(),
        })}`
      ),
    onSuccess: (_receipt, item) => invalidateAfterTrashChange(qc, item),
  });
}

export function useAddTopic(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (name: string) =>
      api.post<Topic>(`/workspaces/${wsId}/topics`, { name }),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.topics(wsId) }),
  });
}
export function useUpdateTopic(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateTopicReq & { id: string }) =>
      api.patch<Topic>(`/topics/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.topics(wsId) }),
  });
}
export function useReorderTopics(wsId: string) {
  const qc = useQueryClient();
  return useMutation<void, Error, string[], { prev?: Topic[] }>({
    mutationFn: (ids) =>
      api.post<void>(`/workspaces/${wsId}/topics/reorder`, { ids }),
    mutationKey: contentMutationKey(wsId),
    onError: (_error, _ids, context) => {
      if (context?.prev) qc.setQueryData(qk.topics(wsId), context.prev);
    },
    onMutate: async (ids) => {
      await qc.cancelQueries({ queryKey: qk.topics(wsId) });
      const prev = qc.getQueryData<Topic[]>(qk.topics(wsId));
      const positions = new Map(ids.map((id, order) => [id, order]));
      qc.setQueryData<Topic[]>(qk.topics(wsId), (list) =>
        list
          ?.map((topic) => {
            const order = positions.get(topic.id);
            return order === undefined ? topic : { ...topic, order };
          })
          .sort((a, b) => a.order - b.order)
      );
      return { prev };
    },
    onSettled: () => refetchContentIfLast(qc, wsId),
  });
}

/** Move and reorder the mixed file/material rows in one destination bucket. */
export function useReorderContent(wsId: string) {
  const qc = useQueryClient();
  return useMutation<
    void,
    Error,
    { topicId: string | null; items: ContentOrderItem[] },
    { prevFiles?: SourceFile[]; prevMaterials?: MaterialRef[] }
  >({
    meta: { errorToast: false },
    mutationFn: ({
      topicId,
      items,
    }: {
      topicId: string | null;
      items: ContentOrderItem[];
    }) =>
      api.post<void>(`/workspaces/${wsId}/content/reorder`, {
        items,
        topicId,
      }),
    mutationKey: contentMutationKey(wsId),
    onError: (_error, _variables, context) => {
      if (context?.prevFiles)
        qc.setQueryData(qk.files(wsId), context.prevFiles);
      if (context?.prevMaterials)
        qc.setQueryData(qk.materials(wsId), context.prevMaterials);
    },
    onMutate: async ({ topicId, items }) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: qk.files(wsId) }),
        qc.cancelQueries({ queryKey: qk.materials(wsId) }),
      ]);
      const prevFiles = qc.getQueryData<SourceFile[]>(qk.files(wsId));
      const prevMaterials = qc.getQueryData<MaterialRef[]>(qk.materials(wsId));
      const positions = new Map(
        items.map((item, position) => [`${item.type}:${item.id}`, position])
      );
      qc.setQueryData<SourceFile[]>(qk.files(wsId), (list) =>
        list?.map((file) => {
          const position = positions.get(`file:${file.id}`);
          return position === undefined ? file : { ...file, position, topicId };
        })
      );
      qc.setQueryData<MaterialRef[]>(qk.materials(wsId), (list) =>
        list?.map((material) => {
          const position = positions.get(`material:${material.id}`);
          return position === undefined
            ? material
            : { ...material, position, topicId };
        })
      );
      return { prevFiles, prevMaterials };
    },
    onSettled: () => refetchContentIfLast(qc, wsId),
  });
}

export function useDeleteTopic(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/topics/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.topics(wsId) });
      qc.invalidateQueries({ queryKey: qk.files(wsId) });
    },
  });
}
/** Patch a single file across its list cache (the workspace's, or the owned
 * files lists for a standalone file) and its detail cache. Returns whether a
 * patched copy is still named as legacy Office (not converted, as far as
 * this tab knows). */
function patchFileInCache(
  qc: QueryClient,
  wsId: string | null,
  fileId: string,
  patch: Partial<SourceFile>
) {
  let legacyNamed = false;
  const apply = (f: SourceFile) => {
    if (f.id !== fileId) return f;
    legacyNamed ||= !!legacyOfficeTarget(f.name);
    return { ...f, ...patch };
  };
  if (wsId) {
    qc.setQueryData<SourceFile[]>(qk.files(wsId), (prev) => prev?.map(apply));
  } else {
    // The owned file lists, then the Files page's, whose rows wrap files.
    qc.setQueriesData<InfiniteData<FilePage>>(
      {
        predicate: ({ queryKey }) => queryKey[2] !== qk.itemsRoot[2],
        queryKey: qk.ownedFilesRoot,
      },
      (prev) =>
        prev && {
          ...prev,
          pages: prev.pages.map((page) => ({
            ...page,
            items: page.items.map(apply),
          })),
        }
    );
    qc.setQueriesData<InfiniteData<ItemPage>>(
      { queryKey: qk.itemsRoot },
      (prev) =>
        prev && {
          ...prev,
          pages: prev.pages.map((page) => ({
            ...page,
            items: page.items.map((item) =>
              item.type === 'file' ? { ...item, file: apply(item.file) } : item
            ),
          })),
        }
    );
  }
  qc.setQueryData<SourceFile>(qk.file(fileId), (prev) => prev && apply(prev));
  return legacyNamed;
}

// MSW has no SSE channel, so fake the progress animation client-side in dev.
function trackIngestTerminal(
  qc: QueryClient,
  wsId: string | null,
  fileId: string,
  status: 'ready' | 'failed',
  stage?: unknown
) {
  const taken = ingestTracker.takeTerminal(fileId, status);
  if (!taken) return;
  const file = wsId
    ? qc
        .getQueryData<SourceFile[]>(qk.files(wsId))
        ?.find((entry) => entry.id === fileId)
    : qc.getQueryData<SourceFile>(qk.file(fileId));
  const kind = file?.kind ?? 'unknown';
  if (status === 'ready') {
    track('source_ingest_completed', {
      durationBucket: durationBucket(taken.durationMs),
      indexed: file?.indexed === true,
      kind,
    });
    return;
  }
  track('source_ingest_failed', {
    kind,
    reason: ingestFailReason(stage),
    stage: ingestStageCode(stage),
  });
}

/** Animates a mock ingest, then reads the outcome from the mock server, which
 * decides it (ready, unindexed or failed) the way a worker would. */
function simulateMswProgress(
  qc: QueryClient,
  wsId: string | null,
  fileId: string
) {
  let pct = 0;
  ingestTracker.markStart(fileId);
  const timer = setInterval(() => {
    pct += 20;
    if (pct < 100) {
      patchFileInCache(qc, wsId, fileId, {
        ingestPct: pct,
        status: pct < 40 ? 'pending' : 'processing',
      });
      return;
    }
    clearInterval(timer);
    void qc.invalidateQueries({
      queryKey: wsId ? qk.files(wsId) : qk.ownedFilesRoot,
    });
    void qc.invalidateQueries({ queryKey: qk.file(fileId) });
  }, 450);
}

/** MSW answers an XHR without upload progress events, so mock uploads tick
 * through progress before the request goes out. */
async function simulateMswUploadProgress(
  onUploadProgress: ((pct: number) => void) | undefined,
  signal: AbortSignal | undefined
) {
  for (let pct = 10; pct < 100; pct += 10) {
    if (signal?.aborted) return;
    onUploadProgress?.(pct);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** Upload the file straight to the bucket; the complete call verifies it,
 * records its SHA-256 when it reads it back and queues its processing (Epo
 * 2026-12-02). */
export function useUploadSource(wsId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: async ({
      file,
      filmDisplay,
      kind,
      topicId,
      topicName,
      parseMode,
      estimatedCreditMicros,
      pageCount,
      durationSeconds,
      batchId,
      batchTotal,
      hidden,
      attemptId,
      handInId,
      onStarted,
      onUploadProgress,
      onWaiting,
      picked,
      signal,
    }: {
      /** What is sent: the picked file, or its compressed copy. */
      file: File;
      /** The file as the user picked it, whose name, size and last-modified
       * time name the upload, so adding it again after a lost answer finds
       * the first upload (Epo 2026-12-02). */
      picked: File;
      filmDisplay?: SourceFile['filmDisplay'];
      kind: SourceFile['kind'];
      /** The submission this file belongs to and its file count; the server
       * sends one notification once every file of the batch settles. */
      batchId: string;
      batchTotal: number;
      topicId?: string | null;
      topicName?: string | null;
      /** The file starts hidden from members (Who can see it); a workspace
       * upload only. */
      hidden?: boolean;
      /** Hands the file in as part of the caller's running paper attempt
       * (standalone uploads only, Epo 2026-11-08). */
      attemptId?: string;
      /** Adds the file to the caller's hand-in on this unmarked assignment
       * (S3): stored, never parsed. */
      handInId?: string;
      /** fast = OpenDataLoader, with OCR on text-less pages; none = store-only
       * for non-text kinds (no parse, not indexed). Text kinds (txt/md/json)
       * still index under none — there is no parse route to pick. */
      parseMode?: 'fast' | 'none';
      /** Browser-side cost estimate at the upload policy rates. The gateway
       * refuses a reservation that would land past its credit headroom; the
       * parser receipt still bills the measured pages. */
      estimatedCreditMicros?: number;
      /** The analysed page count of a fast-parse document; the gateway
       * refuses one past the policy's maxPages. */
      pageCount?: number;
      /** An audio file's length as the browser read it, in whole seconds;
       * the gateway refuses one past the policy's audioMaxDurationSeconds. */
      durationSeconds?: number;
      /** Once the server holds the upload (uploadDirect). */
      onStarted?: () => void;
      onUploadProgress?: (pct: number) => void;
      /** While an upload past the upload rate class waits until it may be
       * sent (uploadDirect). */
      onWaiting?: (waiting: boolean) => void;
      signal?: AbortSignal;
    }) => {
      // A standalone file has no topic or members: the fields stay out.
      const topic = wsId
        ? { topicId: topicId ?? null, topicName: topicName ?? null }
        : undefined;
      const metadata = {
        attemptId,
        batchId,
        batchTotal,
        // Its destination is the workspace and its topic too.
        clientUploadId: await sourceClientUploadId(
          [wsId, attemptId, handInId, topic?.topicId, topic?.topicName?.trim()],
          picked
        ),
        filmDisplay,
        handInId,
        ...(wsId ? { hidden: hidden || undefined, ...topic } : {}),
        contentType: file.type || 'application/octet-stream',
        durationSeconds: durationSeconds || undefined,
        estimatedCreditMicros: estimatedCreditMicros || undefined,
        kind,
        name: file.name,
        pageCount: pageCount || undefined,
        parseMode,
        sizeBytes: file.size,
      };
      return uploadDirect<SourceFile>(
        `${sourcesPath(wsId)}/uploads`,
        metadata,
        file,
        {
          onProgress: onUploadProgress,
          onStarted: async () => {
            onStarted?.();
            if (USE_MSW)
              await simulateMswUploadProgress(onUploadProgress, signal);
          },
          onWaiting,
          signal,
        }
      );
    },
    onSuccess: (file, vars) => {
      // A paper's file shows in its attempt, never in the Files lists.
      if (vars.attemptId) {
        qc.invalidateQueries({
          queryKey: qk.assignmentAttempt(vars.attemptId),
        });
        return;
      }
      if (vars.handInId) {
        qc.invalidateQueries({ queryKey: qk.assignment(vars.handInId) });
        return;
      }
      track('source_uploaded', {
        kind: vars.kind,
        parseMode: vars.parseMode ?? 'fast',
        sizeBucket: sizeBucket(vars.file.size),
      });
      ingestTracker.markStart(file.id);
      const added = { ...file, ingestPct: 0, status: file.status ?? 'pending' };
      if (wsId) {
        // Insert immediately so the row (with its progress bar) shows up at once.
        qc.setQueryData<SourceFile[]>(qk.files(wsId), (prev) => {
          const next = prev ? [...prev] : [];
          if (!next.some((f) => f.id === file.id)) next.push(added);
          return next;
        });
        qc.invalidateQueries({ queryKey: qk.topics(wsId) });
        // The file counts against the workspace from upload, not from ingest.
        qc.invalidateQueries({ queryKey: qk.workspace(wsId) });
        qc.invalidateQueries({ queryKey: qk.workspaceStats(wsId) });
      } else {
        // A standalone file's status lives in its own query, which its
        // ingest events patch, and in the Files page's list.
        qc.setQueryData<SourceFile>(qk.file(file.id), added);
        qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
      }
      if (file.status === 'ready') {
        trackIngestTerminal(qc, wsId, file.id, 'ready', 'done');
      }
      if (USE_MSW) simulateMswProgress(qc, wsId, file.id);
    },
  });
}

/** Patch the file caches from one ingest progress event; a standalone file's
 * (no workspace) patches the owned files lists. */
function applyIngestEvent(
  qc: QueryClient,
  wsId: string | null,
  value: IngestEvent
) {
  const { fileId, status } = value;
  const patch: Partial<SourceFile> = { ingestPct: value.pct, status };
  if (typeof value.indexed === 'boolean') patch.indexed = value.indexed;
  if (status === 'pending' || status === 'processing') {
    ingestTracker.markStart(fileId);
  }
  const legacyNamed = patchFileInCache(qc, wsId, fileId, patch);
  const ended = status === 'ready' || status === 'failed';
  if (ended) trackIngestTerminal(qc, wsId, fileId, status, value.stage);
  // The end's refetch brings the thumbnail. A converted legacy Office file is
  // renamed, which no event says and, for a standalone file, no tree event
  // either: the worker's event after the swap (pending for the parse, or
  // ready) rereads the list and the detail still named as legacy.
  if (ended || (!wsId && legacyNamed)) {
    qc.invalidateQueries({
      queryKey: wsId ? qk.files(wsId) : qk.ownedFilesRoot,
    });
    qc.invalidateQueries({ queryKey: qk.file(fileId) });
  }
  if (ended) {
    // A ready file has downloadable source bytes; refresh pending links.
    qc.invalidateQueries({
      queryKey: qk.fileLinks(fileId),
      refetchType: 'active',
    });
  }
}

/** Patch the file caches from the ingest poll's answer (ingestPoll.ts), the
 * fallback for a missed event: what changed is patched as its event would be,
 * and each list holding a file that ended is read once for the end's fields. */
export function applyIngestStatuses(qc: QueryClient, files: SourceFile[]) {
  const ended = new Set<string>();
  for (const file of files) {
    const wsId = file.workspaceId || null;
    const cached = wsId
      ? qc
          .getQueryData<SourceFile[]>(qk.files(wsId))
          ?.find((entry) => entry.id === file.id)
      : qc.getQueryData<SourceFile>(qk.file(file.id));
    if (cached?.status === file.status) continue;
    patchFileInCache(qc, wsId, file.id, {
      indexed: file.indexed,
      status: file.status,
    });
    if (file.status !== 'ready' && file.status !== 'failed') continue;
    trackIngestTerminal(qc, wsId, file.id, file.status);
    ended.add(wsId ?? '');
    qc.invalidateQueries({ queryKey: qk.file(file.id) });
    qc.invalidateQueries({
      queryKey: qk.fileLinks(file.id),
      refetchType: 'active',
    });
  }
  for (const wsId of ended)
    qc.invalidateQueries({
      queryKey: wsId ? qk.files(wsId) : qk.ownedFilesRoot,
    });
}

/* ---------------- chat & generate ---------------- */

/** A chat's conversations route: one workspace's, or with null the account
 * chat's (chat across all the user's files). */
export const conversationsPath = (wsId: string | null) =>
  wsId ? `/workspaces/${wsId}/conversations` : '/conversations';

/** A chat's list a page at a time (Epo 2026-11-10: a chat list grows fast):
 * pinned first, then the latest activity; `archived` the archived ones. The
 * live list is stored, so a reopened chat panel paints at once. */
export const conversationsQuery = (wsId: string | null, archived = false) =>
  infiniteQueryOptions({
    ...(archived ? {} : persisted),
    enabled: wsId !== '',
    getNextPageParam: (last: ConversationPage) => last.nextCursor || undefined,
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api.get<ConversationPage>(
        `${conversationsPath(wsId)}${listSearch({ archived: archived ? 'true' : undefined }, pageParam)}`
      ),
    queryKey: archived
      ? qk.archivedConversations(wsId)
      : qk.conversations(wsId),
  });
/** The pages loaded so far as one list, with the paging to load the next. */
export const useConversations = (
  wsId: string | null,
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    ...conversationsQuery(wsId),
    meta: queryMeta(options),
    select: pagedRows,
  });

/** One conversation by id: the open chat's title when the list's loaded pages
 * don't hold it (a link to an old chat). */
export const useConversation = (
  convId: string | null,
  options?: QueryUiOptions
) =>
  useQuery({
    enabled: !!convId,
    meta: queryMeta(options),
    queryFn: () => api.get<Conversation>(`/conversations/${convId}`),
    queryKey: qk.conversation(convId ?? ''),
  });

/** Stored, so a reopened chat paints at once; every open refetches, since
 * another tab or device may have added turns (Epo 2026-10-29). */
export const messagesQuery = (convId: string | null) =>
  queryOptions({
    ...persisted,
    enabled: !!convId,
    queryFn: () => api.get<WireMessage[]>(`/conversations/${convId}/messages`),
    queryKey: qk.messages(convId ?? ''),
    staleTime: 0,
  });
export const useMessages = (convId: string | null, options?: QueryUiOptions) =>
  useQuery({ ...messagesQuery(convId), meta: queryMeta(options) });

/** Transcribes a chat voice recording for the composer; it shows failures
 * inline, and the user records again (nothing retries). */
export function useTranscribeVoice(wsId: string | null) {
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (clip: Blob) =>
      api.postBlob<VoiceTranscription>(
        wsId
          ? `/workspaces/${wsId}/voice-transcriptions`
          : '/voice-transcriptions',
        clip
      ),
  });
}

export const useArchivedConversations = (
  wsId: string | null,
  enabled: boolean,
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    ...conversationsQuery(wsId, true),
    enabled: enabled && wsId !== '',
    meta: queryMeta(options),
    select: pagedRows,
  });

/** Rename, pin or archive one thread; the live and archived lists refetch. */
export function useUpdateConversation(
  wsId: string | null,
  options?: MutationUiOptions
) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({ id, ...body }: UpdateConversationReq & { id: string }) =>
      api.patch<Conversation>(`/conversations/${id}`, body),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.conversations(wsId) }),
  });
}

/** Stop a running turn: the server saves it as it stands and starts nothing
 * further; a failure toasts and the turn goes on. */
export function useStopChatTurn(options?: MutationUiOptions) {
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({
      conversationId,
      messageId,
    }: {
      conversationId: string;
      messageId: string;
    }) =>
      api.post<void>(
        `/conversations/${conversationId}/messages/${messageId}/stop`
      ),
  });
}

export function useDeleteConversation(
  wsId: string | null,
  options?: MutationUiOptions
) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (convId: string) => api.del<void>(`/conversations/${convId}`),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.conversations(wsId) }),
  });
}

/** Unarchive all or delete all of a workspace's archived threads, or with
 * null the account chat's. */
export function useArchivedConversationsAction(
  wsId: string | null,
  options?: MutationUiOptions
) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (action: 'unarchive' | 'delete') => {
      const base = wsId
        ? `/workspaces/${wsId}/conversations`
        : '/conversations';
      return action === 'unarchive'
        ? api.post<void>(`${base}/unarchive`)
        : api.del<void>(`${base}/archived`);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.conversations(wsId) }),
  });
}
export function useGenerate(wsId: string, options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (opts: GenerateOptions) =>
      api.post<unknown>(`/workspaces/${wsId}/generate`, opts),
    onError: (error) => {
      track('material_generate_failed', {
        kind: 'quiz',
        reason: failureReason(error),
      });
    },
    onSuccess: async () => {
      track('material_generated', { kind: 'quiz', workspaceId: wsId });
      await Promise.all([
        qc.invalidateQueries({ queryKey: qk.materials(wsId) }),
        qc.invalidateQueries({ queryKey: qk.itemsRoot }),
        qc.invalidateQueries({ queryKey: qk.ownedMaterialsRoot }),
        qc.invalidateQueries({ queryKey: qk.practice(wsId) }),
      ]);
    },
  });
}

/* ---------------- study materials ---------------- */
/** Unified, workspace-scoped list of study materials (mindmaps, diagrams,
 * quizzes, flashcardSets) for the left panel. Not topic-scoped. */
export const materialsQuery = (wsId: string) =>
  queryOptions({
    ...persisted,
    enabled: !!wsId,
    queryFn: () => api.get<MaterialRef[]>(`/workspaces/${wsId}/materials`),
    queryKey: qk.materials(wsId),
  });
export const useMaterials = (wsId: string, options?: QueryUiOptions) =>
  useQuery({
    ...materialsQuery(wsId),
    meta: queryMeta(options),
    refetchOnWindowFocus: true,
  });

export const materialQuery = (id: string | null) =>
  queryOptions({
    enabled: !!id,
    // A note this device keeps a copy of reads without its body: the copy
    // paints it and the room answers the difference (Epo 2026-11-04). A body
    // this read already holds stays: what shows from it must not go away.
    queryFn: async ({ client }): Promise<Material> => {
      if (!(id && holdsNoteCopy(id))) return api.get(`/materials/${id}`);
      const read = await api.get<Material>(`/materials/${id}?noContent=true`);
      const held = client.getQueryData<Material>(qk.material(id));
      return held && !held.contentOmitted
        ? { ...read, content: held.content }
        : { ...read, contentOmitted: true };
    },
    queryKey: qk.material(id ?? ''),
    staleTime: 5000,
  });

/** A read that needs the body whatever the device holds (an export). */
export const materialWithBodyQuery = (id: string) =>
  queryOptions({
    queryFn: () => api.get<Material>(`/materials/${id}`),
    queryKey: [...qk.material(id), 'body'],
    staleTime: 0,
  });
export const useMaterial = (id: string | null, options?: QueryUiOptions) =>
  useQuery({ ...materialQuery(id), meta: queryMeta(options) });

/** The blocks a member can open (GET /materials), every page keyed by its
 * filters: the workspace canvas reads a workspace's quizzes and sets from it. */
export const useOwnedMaterials = (params: MaterialListParams = {}) =>
  useInfiniteQuery({
    getNextPageParam: (last: MaterialPage) => last.nextCursor || undefined,
    initialPageParam: '',
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }: { pageParam: string }) =>
      api.get<MaterialPage>(
        `/materials${listSearch(
          {
            kind: params.kinds,
            location: params.locations,
            scope: params.scope,
            workspaceId: params.workspaceIds,
          },
          pageParam
        )}`
      ),
    queryKey: qk.ownedMaterials(params),
  });
/** A block made, renamed or deleted: the Files page's list and the lists of
 * blocks alone. */
function invalidateOwnedMaterials(qc: QueryClient) {
  invalidateItemLists(qc, qk.itemsRoot);
  invalidateItemLists(qc, qk.ownedMaterialsRoot);
  // The workspace reads say whether a quiz or set is held (hasQuiz,
  // hasFlashcards): their own key alone, not what sits under it.
  void invalidateItems(qc, {
    predicate: ({ queryKey }) =>
      queryKey.length === 2 && queryKey[0] === qk.workspace('')[0],
  });
}

/** Create a note outside any workspace. */
export function useCreateStandaloneNote() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { title?: string }) =>
      api.post<Material>('/materials', { kind: 'note', ...body }),
    onSuccess: () => invalidateOwnedMaterials(qc),
  });
}

/** The films a copied item links may land beside it as files (Epo
 * 2026-12-22). */
export function invalidateFilmCopies(qc: QueryClient, wsId?: string) {
  qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
  if (wsId) qc.invalidateQueries({ queryKey: qk.files(wsId) });
}

/** Copy a material into a workspace the caller edits (in a topic, an
 * existing one or one named), or with no workspace into a private copy. */
export function useCloneMaterial(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({ id, body }: { id: string; body: CloneMaterialReq }) =>
      api.post<Copied<Material>>(`/materials/${id}/clone`, body),
    onSuccess: (material, { body }) => {
      trackItemCloned(
        material.kind === 'quiz' || material.kind === 'flashcards'
          ? material.kind
          : 'material'
      );
      invalidateAllMaterials(qc);
      invalidateFilmCopies(qc, material.workspaceId);
      if (body.topicName && material.workspaceId)
        qc.invalidateQueries({ queryKey: qk.topics(material.workspaceId) });
    },
  });
}

/** Copy a file into a workspace the caller edits, in a topic or none, or
 * into No workspace (no workspaceId). */
export function useCloneFile(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({ id, body }: { id: string; body: CloneFileReq }) =>
      api.post<SourceFile>(`/files/${id}/clone`, body),
    onSuccess: (file, { body }) => {
      trackItemCloned('file');
      if (file.workspaceId)
        qc.invalidateQueries({ queryKey: qk.files(file.workspaceId) });
      qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
      if (body.topicName)
        qc.invalidateQueries({ queryKey: qk.topics(file.workspaceId) });
    },
  });
}

/** The Create tab's Blank DOCX and Blank XLSX: a stored, unprocessed file
 * the caller pays for. */
/** A blank Word or Excel file; null makes it standalone (No workspace). */
export function useCreateBlankFile(wsId: string | null) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateBlankFileReq) =>
      api.post<SourceFile>(
        wsId ? `/workspaces/${wsId}/files/blank` : '/files/blank',
        body
      ),
    onSuccess: () => {
      // Files' lists, the items one included.
      qc.invalidateQueries({ queryKey: qk.ownedFilesRoot });
      if (!wsId) return;
      qc.invalidateQueries({ queryKey: qk.files(wsId) });
      qc.invalidateQueries({ queryKey: qk.workspace(wsId) });
      qc.invalidateQueries({ queryKey: qk.workspaceStats(wsId) });
    },
  });
}

/** Standalone material sharing (notes); quizzes and flashcard sets keep their
 * typed sharing routes. */
export function useUpdateMaterialSharing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, privacy }: { id: string; privacy: Privacy }) =>
      api.patch<Material>(`/materials/${id}/sharing`, { privacy }),
    onSuccess: (material) => {
      qc.setQueryData<Material>(qk.material(material.id), material);
      invalidateOwnedMaterials(qc);
    },
  });
}

/** Hide a workspace file or material from the workspace's members, or show
 * it again (Epo 2026-11-03): owners and editors, from the item's menu. */
export function useSetHidden(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      type,
      hidden,
    }: HiddenBody & { id: string; type: 'file' | 'material' }) =>
      api.put<HiddenBody>(
        `/${type === 'file' ? 'files' : 'materials'}/${id}/hidden`,
        { hidden }
      ),
    // Returned, so the write stays pending until the lists show it: the menu's
    // switch draws the value being sent meanwhile (useToggleHidden).
    // The account's Files page lists the item too (`qk.itemsRoot`).
    onSuccess: (_result, { id, type }) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.itemsRoot }),
        ...(type === 'file'
          ? [
              qc.invalidateQueries({ queryKey: qk.files(wsId) }),
              qc.invalidateQueries({ queryKey: qk.file(id) }),
            ]
          : [
              qc.invalidateQueries({ queryKey: qk.materials(wsId) }),
              qc.invalidateQueries({ queryKey: qk.material(id) }),
            ]),
      ]),
  });
}

export function useDeleteMaterial(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/materials/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.materials(wsId) });
      invalidateOwnedMaterials(qc);
      qc.invalidateQueries({ queryKey: qk.trash() });
    },
  });
}

/** Delete a block from a list spanning workspaces (Files › Blocks): each
 * delete refreshes the block's own workspace. */
export function useDeleteOwnedMaterial() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: Pick<MaterialListItem, 'id' | 'workspaceId'>) =>
      api.del<void>(`/materials/${id}`),
    onSuccess: (_data, { id, workspaceId }) => {
      dropPagedRows<Item>(
        qc,
        qk.itemsRoot,
        (row) => row.type === 'material' && row.material.id === id
      );
      if (workspaceId) invalidateItemLists(qc, qk.materials(workspaceId));
      invalidateOwnedMaterials(qc);
      invalidateItemLists(qc, qk.trash());
    },
  });
}

/** Create the quiz or flashcard set a note embeds; the caller inserts the
 * returned id as a reference block. */
export function useCreateEmbeddedMaterial() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      noteId,
      ...body
    }: CreateEmbeddedMaterialReq & { noteId: string }) =>
      api.post<Copied<Material>>(`/materials/${noteId}/embedded`, body),
    onSuccess: (material, { sourceId }) => {
      invalidateOwnedMaterials(qc);
      if (sourceId) invalidateFilmCopies(qc, material.workspaceId);
    },
  });
}

/** Create a workspace material of any kind; non-note kinds pass content
 * holding their element. */
export function useCreateMaterial(wsId: string, options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (body: CreateMaterialReq) =>
      api.post<Material>(`/workspaces/${wsId}/materials`, body),
    onSuccess: (mt) => {
      if (mt.kind === 'note') track('note_created', { workspaceId: wsId });
      qc.invalidateQueries({ queryKey: qk.materials(wsId) });
      // Practice lists the workspace's quizzes from here.
      if (mt.kind === 'quiz')
        qc.invalidateQueries({ queryKey: qk.practice(wsId) });
      invalidateOwnedMaterials(qc);
      qc.setQueryData(qk.material(mt.id), mt);
    },
  });
}

/** A quiz in the workspace copied from picked bank questions, images and all
 * (New quiz's From the bank). */
export function useCreateBankQuiz(wsId: string, options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({
      bankId,
      ...body
    }: { bankId: string } & Omit<BankQuizReq, 'workspaceId'>) =>
      api.post<Material & { droppedAssets: DroppedAsset[] }>(
        `/item-banks/${encodeURIComponent(bankId)}/quizzes`,
        { ...body, workspaceId: wsId }
      ),
    onSuccess: (mt) => {
      invalidateFilmCopies(qc, wsId);
      qc.invalidateQueries({ queryKey: qk.materials(wsId) });
      qc.invalidateQueries({ queryKey: qk.practice(wsId) });
      invalidateOwnedMaterials(qc);
      qc.setQueryData(qk.material(mt.id), mt);
    },
  });
}

/** The quiz editor's From the bank: copies of the picked bank questions,
 * images made the quiz's own, for the editor to insert through its rooms. */
export function useCopyBankQuestions(quizId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BankQuestionsCopyReq) =>
      api.post<{ droppedAssets: DroppedAsset[]; questions: Question[] }>(
        `/quizzes/${encodeURIComponent(quizId)}/bank-questions`,
        body
      ),
    onSuccess: () =>
      invalidateFilmCopies(
        qc,
        qc.getQueryData<Material>(qk.material(quizId))?.workspaceId
      ),
  });
}

/** Patch material metadata. Content is authoritative in the Yjs room. */
export function useUpdateMaterial(wsId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateMaterialReq }) =>
      api.patch<MaterialUpdateResult>(`/materials/${id}/metadata`, patch),
    onSuccess: (result, { id, patch }) => {
      const artwork = patch.cover !== undefined || patch.clearCover;
      if (artwork) invalidateAllMaterials(qc);
      else invalidateOwnedMaterials(qc);
      qc.setQueryData<Material>(qk.material(id), (current) =>
        current
          ? {
              ...current,
              ...(patch.title === undefined ? {} : { title: patch.title }),
              ...(patch.description === undefined
                ? {}
                : { description: patch.description.trim() }),
              ...(patch.noteFont === undefined
                ? {}
                : { noteFont: patch.noteFont }),
              ...(patch.scopeTopics === undefined
                ? {}
                : { scopeTopics: patch.scopeTopics }),
              ...(patch.scopeFileNames === undefined
                ? {}
                : { scopeFileNames: patch.scopeFileNames }),
              contentBytes: result.contentBytes,
              revision: result.revision,
              updatedAt: result.updatedAt,
            }
          : current
      );
      if (
        !artwork &&
        (patch.title !== undefined ||
          patch.scopeTopics !== undefined ||
          patch.scopeFileNames !== undefined)
      ) {
        qc.invalidateQueries({ queryKey: qk.materials(wsId) });
      }
      // Refresh the page's metadata and "Last edited by" line.
      if (
        artwork ||
        patch.description !== undefined ||
        patch.tags !== undefined ||
        patch.title !== undefined ||
        patch.noteFont !== undefined
      ) {
        qc.invalidateQueries({ queryKey: qk.material(id) });
      }
      if (patch.tags !== undefined) {
        qc.invalidateQueries({ queryKey: qk.tags('material') });
      }
      if (
        artwork ||
        patch.title !== undefined ||
        patch.description !== undefined ||
        patch.tags !== undefined
      ) {
        qc.invalidateQueries({ queryKey: qk.exploreAll });
      }
      if (artwork || patch.title !== undefined) {
        qc.invalidateQueries({ queryKey: qk.quiz(id) });
        qc.invalidateQueries({ queryKey: qk.flashcardSet(id) });
        if (wsId) qc.invalidateQueries({ queryKey: qk.filesRecent(wsId) });
      }
    },
  });
}

/* ---------------- editor collaboration ---------------- */
export const workspaceMembersQuery = (workspaceId: string, enabled = true) =>
  queryOptions({
    enabled: !!workspaceId && enabled,
    queryFn: () =>
      api.get<WorkspaceMember[]>(`/workspaces/${workspaceId}/members`),
    queryKey: qk.workspaceMembers(workspaceId),
  });

export const useWorkspaceMembers = (
  workspaceId: string,
  enabled = true,
  options?: QueryUiOptions
) =>
  useQuery({
    ...workspaceMembersQuery(workspaceId, enabled),
    meta: queryMeta(options),
  });

/**
 * Mention directory. Unlike the member roster this is readable by shared-link
 * collaborators, so the editor may request it without knowing whether the
 * current user holds a membership row.
 */
export const workspaceCollaboratorsQuery = (
  workspaceId: string,
  enabled = true
) =>
  queryOptions({
    enabled: !!workspaceId && enabled,
    queryFn: () =>
      api.get<WorkspaceCollaborator[]>(
        `/workspaces/${workspaceId}/collaborators`
      ),
    queryKey: qk.workspaceCollaborators(workspaceId),
  });

export const useWorkspaceCollaborators = (
  workspaceId: string,
  enabled = true,
  options?: QueryUiOptions
) =>
  useQuery({
    ...workspaceCollaboratorsQuery(workspaceId, enabled),
    meta: queryMeta(options),
  });

/** The owner's pending invites: every typed address, as typed. */
export const workspaceInvitesQuery = (workspaceId: string) =>
  queryOptions({
    queryFn: () =>
      api.get<PendingWorkspaceInvite[]>(`/workspaces/${workspaceId}/invites`),
    queryKey: qk.workspaceInvites(workspaceId),
  });
export const useWorkspaceInvites = (
  workspaceId: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    ...workspaceInvitesQuery(workspaceId),
    enabled: !!workspaceId && options?.enabled !== false,
    meta: queryMeta(options),
  });

// Invite and cancel failures render inside the form, not as toasts.
export function useCreateWorkspaceInvite(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (body: CreateWorkspaceInviteReq) =>
      api.post<void>(`/workspaces/${workspaceId}/invites`, body),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.workspaceInvites(workspaceId) }),
  });
}

export function useCancelWorkspaceInvite(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (inviteId: string) =>
      api.del<void>(`/workspaces/${workspaceId}/invites/${inviteId}`),
    onSettled: () =>
      qc.invalidateQueries({ queryKey: qk.workspaceInvites(workspaceId) }),
  });
}

/** What joining shares, for the invite's own invitee; anyone else gets the
 * same unavailable answer as Accept. Not kept once the page leaves, since the
 * key holds the token. */
export const useWorkspaceInvitePreview = (token: string | undefined) =>
  useQuery({
    enabled: !!token,
    gcTime: 0,
    meta: queryMeta({ errorBoundary: false }),
    queryFn: () =>
      api.get<InvitePreview>(
        `/workspace-invites/${encodeURIComponent(token ?? '')}`
      ),
    queryKey: ['workspace-invite', token],
  });

export function useAcceptWorkspaceInvite() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (token: string) =>
      api.post<WorkspaceMember>(
        `/workspace-invites/${encodeURIComponent(token)}/accept`
      ),
    onSuccess: (member) => {
      track('invite_accepted', { role: member.role });
      qc.invalidateQueries({ queryKey: ['workspaces'] });
      qc.invalidateQueries({ queryKey: qk.todo });
      qc.invalidateQueries({ queryKey: qk.workspace(member.workspaceId) });
      qc.invalidateQueries({
        queryKey: qk.workspaceMembers(member.workspaceId),
      });
      qc.invalidateQueries({ queryKey: qk.notifications });
      qc.invalidateQueries({ queryKey: qk.notificationUnread });
    },
  });
}

export function useUpdateWorkspaceMember(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      userId,
      ...body
    }: UpdateWorkspaceMemberReq & { userId: string }) =>
      api.patch<void>(`/workspaces/${workspaceId}/members/${userId}`, body),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.workspaceMembers(workspaceId) }),
  });
}

/** A member leaving `workspaceId`: the owner's remove call on its own row.
 * Its files drop out of the All files lists and search, as a visitor's do. */
export function useLeaveWorkspace(
  workspaceId: string,
  options?: MutationUiOptions
) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: (userId: string) =>
      api.del<void>(`/workspaces/${workspaceId}/members/${userId}`),
    onSuccess: () => invalidateVisitLists(qc, true),
  });
}

export function useRemoveWorkspaceMember(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) =>
      api.del<void>(`/workspaces/${workspaceId}/members/${userId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.workspaceMembers(workspaceId) });
      // A removed member also leaves the mention directory. Role changes do
      // not, since the directory carries no roles.
      qc.invalidateQueries({
        queryKey: qk.workspaceCollaborators(workspaceId),
      });
    },
  });
}

export const materialDiscussionsQuery = (materialId: string) =>
  queryOptions({
    enabled: !!materialId,
    queryFn: () =>
      api.get<MaterialDiscussion[]>(`/materials/${materialId}/discussions`),
    queryKey: qk.materialDiscussions(materialId),
  });

export const useMaterialDiscussions = (
  materialId: string,
  options?: QueryUiOptions
) =>
  useQuery({
    ...materialDiscussionsQuery(materialId),
    meta: queryMeta(options),
  });

export function useCreateMaterialDiscussion(materialId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateDiscussionReq) =>
      api.post<MaterialDiscussion>(
        `/materials/${materialId}/discussions`,
        body
      ),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.materialDiscussions(materialId) }),
  });
}

export function useCreateMaterialComment(materialId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      discussionId,
      ...body
    }: CreateCommentReq & { discussionId: string }) =>
      api.post<MaterialComment>(`/discussions/${discussionId}/comments`, body),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.materialDiscussions(materialId) }),
  });
}

export function useUpdateMaterialComment(materialId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      commentId,
      ...body
    }: UpdateCommentReq & { commentId: string }) =>
      api.patch<MaterialComment>(`/comments/${commentId}`, body),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.materialDiscussions(materialId) }),
  });
}

export function useDeleteMaterialComment(materialId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (commentId: string) => api.del<void>(`/comments/${commentId}`),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.materialDiscussions(materialId) }),
  });
}

export function useDeleteMaterialDiscussion(materialId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (discussionId: string) =>
      api.del<void>(`/discussions/${discussionId}`),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.materialDiscussions(materialId) }),
  });
}

/** A room token; `keys` asks for a quiz's keys document (editors who can
 * write only, live-items), `read` for a read channel whatever the user may do
 * (a View or a study page, which never write: REVIEW5 N2). `previousToken`,
 * the session's last token for the room, asks for its client id again
 * (Q236). */
export const getMaterialCollaborationToken = (
  materialId: string,
  {
    access,
    document,
    previousToken,
  }: { access?: 'read'; document?: 'keys'; previousToken?: string } = {}
) =>
  api
    .post<MaterialCollaborationToken>(
      `/materials/${materialId}/collaboration-token`,
      document || access || previousToken
        ? { access, document, previousToken }
        : undefined
    )
    .then((token) => {
      // A newer room schema retires the material's agent Undo payloads (Q122).
      sawRoom(token.room);
      return token;
    });

/** A quiz's or set's stored Yjs state (or a quiz's keys), for a writer whose
 * room the collaboration server refused for memory with no device copy to
 * edit on (todo-collab-memory.md decision 5 B). */
export const getMaterialCollaborationState = (
  materialId: string,
  document?: 'keys'
) =>
  api.get<MaterialCollaborationState>(
    `/materials/${materialId}/collaboration-state${document ? `?document=${document}` : ''}`
  );

/** A material's room token, as its editor asks for it. */
export const materialTokenQuery = (materialId: string) =>
  queryOptions({
    meta: queryMeta({ errorBoundary: false }),
    queryFn: () => getMaterialCollaborationToken(materialId),
    queryKey: ['material', materialId, 'collaboration-token'],
    staleTime: MATERIAL_TOKEN_STALE_MS,
  });

export function useMaterialCollaborationToken(
  materialId: string,
  enabled = true,
  options?: QueryUiOptions
) {
  return useQuery({
    ...materialTokenQuery(materialId),
    enabled: !!materialId && enabled,
    meta: queryMeta(options),
  });
}

/** File a material under a topic (membership), or unfile it (topicId=null).
 * The API uses an empty-string sentinel to unfile; null maps to "". Optimistic:
 * patches the materials list + single-material caches, rolls back on error. */
export function useMoveMaterial(wsId: string) {
  const qc = useQueryClient();
  return useMutation<
    MaterialUpdateResult,
    Error,
    { id: string; topicId: string | null },
    { prevList?: MaterialRef[]; prevMaterial?: Material }
  >({
    meta: { errorToast: false },
    mutationFn: ({ id, topicId }: { id: string; topicId: string | null }) =>
      api.patch<MaterialUpdateResult>(`/materials/${id}/metadata`, {
        topicId: topicId ?? '',
      }),
    mutationKey: contentMutationKey(wsId),
    onError: (_e, { id }, ctx) => {
      if (ctx?.prevList) qc.setQueryData(qk.materials(wsId), ctx.prevList);
      if (ctx?.prevMaterial) qc.setQueryData(qk.material(id), ctx.prevMaterial);
    },
    onMutate: async ({ id, topicId }) => {
      await qc.cancelQueries({ queryKey: qk.materials(wsId) });
      const prevList = qc.getQueryData<MaterialRef[]>(qk.materials(wsId));
      const prevMaterial = qc.getQueryData<Material>(qk.material(id));
      qc.setQueryData<MaterialRef[]>(qk.materials(wsId), (prev) =>
        prev?.map((r) => (r.id === id ? { ...r, topicId } : r))
      );
      qc.setQueryData<Material>(qk.material(id), (prev) =>
        prev ? { ...prev, topicId } : prev
      );
      return { prevList, prevMaterial };
    },
    onSettled: () => refetchContentIfLast(qc, wsId),
    onSuccess: (result) =>
      qc.setQueryData<Material>(qk.material(result.id), (current) =>
        current ? { ...current, ...result } : current
      ),
  });
}

/* ---------------- quizzes ---------------- */
export const quizQuery = (id: string, variant = 0) =>
  queryOptions({
    enabled: !!id,
    queryFn: () =>
      api.get<Quiz>(`/quizzes/${id}${variant ? `?variant=${variant}` : ''}`),
    queryKey: variant ? ([...qk.quiz(id), variant] as const) : qk.quiz(id),
  });
export const useQuiz = (
  id: string,
  options?: QueryUiOptions & { fresh?: boolean; variant?: number }
) =>
  useQuery({
    ...quizQuery(id, options?.variant),
    ...(options?.fresh ? { refetchOnMount: 'always' as const } : {}),
    meta: queryMeta(options),
  });
/** The quiz with its answer key, for those who may edit it (the editor and
 * note export). Every other read is answer-free. */
export const quizEditQuery = (id: string) =>
  queryOptions({
    enabled: !!id,
    queryFn: () => api.get<EditableQuiz>(`/quizzes/${id}/edit`),
    queryKey: [...qk.quiz(id), 'edit'] as const,
  });

// Persisted: the quiz page resumes its open attempt from it.
export const attemptQuery = (id: string) =>
  queryOptions({
    ...persisted,
    enabled: !!id,
    queryFn: () => api.get<AttemptDetail>(`/attempts/${id}`),
    queryKey: qk.attempt(id),
  });
export const useAttempt = (id: string, options?: QueryUiOptions) =>
  useQuery({ ...attemptQuery(id), meta: queryMeta(options) });

/** Invalidate every workspace's materials list (quiz/flashcardSet edits change titles
 * shown in the left panel but don't carry a workspace id). */
function invalidateAllMaterials(qc: ReturnType<typeof useQueryClient>) {
  qc.invalidateQueries({
    predicate: (q) =>
      Array.isArray(q.queryKey) &&
      q.queryKey[0] === 'workspace' &&
      q.queryKey[2] === 'materials',
  });
  invalidateOwnedMaterials(qc);
}

export function useCreateQuiz() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateQuizReq) =>
      api.post<EditableQuiz>('/quizzes', body),
    onSuccess: () => {
      invalidateOwnedMaterials(qc);
      invalidateAllMaterials(qc);
    },
  });
}
function invalidateQuiz(qc: ReturnType<typeof useQueryClient>, id: string) {
  invalidateOwnedMaterials(qc);
  qc.invalidateQueries({ queryKey: qk.quiz(id) });
  qc.invalidateQueries({ queryKey: qk.material(id) });
  invalidateAllMaterials(qc);
}

export function useUpdateQuizSharing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...body
    }: UpdateStandaloneSharingReq & { id: string }) =>
      api.patch<EditableQuiz>(`/quizzes/${id}/sharing`, body),
    onSuccess: (_d, v) => {
      invalidateQuiz(qc, v.id);
      qc.invalidateQueries({ queryKey: qk.exploreAll });
    },
  });
}
export function useDeleteQuiz() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/quizzes/${id}`),
    onSuccess: () => {
      invalidateOwnedMaterials(qc);
      qc.invalidateQueries({ queryKey: qk.trash() });
      invalidateAllMaterials(qc);
    },
  });
}
export function loadQuizAnswer(
  quizId: string,
  questionId: string,
  variant = 0
) {
  return api.get<Question>(
    `/quizzes/${quizId}/answer?questionId=${encodeURIComponent(questionId)}${variant ? `&variant=${variant}` : ''}`
  );
}

/** Checks one question of a quiz attempt: the server grades it, adds it to
 * the attempt (a new one when `attemptId` is missing or unknown) and returns
 * the attempt so far, with the key for each checked question. */
export function useCheckQuizQuestion(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({
      embedded = false,
      variant = 0,
      quizId,
      ...body
    }: CheckQuizQuestionReq & {
      variant?: number;
      /** A quiz inside a note keeps nothing, so its drawings' pictures stay. */
      embedded?: boolean;
      quizId: string;
    }) =>
      withCodingOutputs(body.answers as Answers, () =>
        api.get(
          `/quizzes/${quizId}/coding-inputs?questionId=${encodeURIComponent(body.questionId)}`
        )
      )
        .then((values) => answersForCheck(values, !embedded))
        .then((answers) =>
          api.post<AttemptDetail>(
            `/quizzes/${quizId}/check${variant ? `?variant=${variant}` : ''}`,
            {
              ...body,
              answers,
            }
          )
        ),
    onSuccess: (attempt) => {
      // An embedded quiz records nothing: its attempt comes back without an id.
      if (!attempt.id) return;
      qc.setQueryData(qk.attempt(attempt.id), attempt);
      qc.invalidateQueries({ queryKey: qk.historyRoot });
      void invalidateStudy(qc);
    },
  });
}

/* ---------------- flashcards ---------------- */
export function useCreateFlashcardSet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateFlashcardSetReq) =>
      api.post<FlashcardSet>('/flashcards', body),
    onSuccess: () => {
      invalidateAllMaterials(qc);
    },
  });
}

export const flashcardSetQuery = (id: string) =>
  queryOptions({
    enabled: !!id,
    queryFn: () => api.get<FlashcardSet>(`/flashcards/${id}`),
    queryKey: qk.flashcardSet(id),
  });

export const useFlashcardSet = (
  id: string,
  options?: QueryUiOptions & { fresh?: boolean }
) =>
  useQuery({
    ...flashcardSetQuery(id),
    ...(options?.fresh ? { refetchOnMount: 'always' as const } : {}),
    meta: queryMeta(options),
  });

export const cardsQuery = (flashcardSetId: string) =>
  queryOptions({
    enabled: !!flashcardSetId,
    queryFn: () => api.get<Flashcard[]>(`/flashcards/${flashcardSetId}/cards`),
    queryKey: qk.cards(flashcardSetId),
  });
export const useCards = (
  flashcardSetId: string,
  options?: QueryUiOptions & { fresh?: boolean }
) =>
  useQuery({
    ...cardsQuery(flashcardSetId),
    ...(options?.fresh ? { refetchOnMount: 'always' as const } : {}),
    meta: queryMeta(options),
  });
/* ---------------- study progress and review ---------------- */

/** The workspace's Practice page: suggestions, every quiz members can see
 * and the caller's own topic reviews; owners and editors also get counts. */
export const practiceQuery = (workspaceId: string) =>
  queryOptions({
    queryFn: () => api.get<Practice>(`/workspaces/${workspaceId}/practice`),
    queryKey: qk.practice(workspaceId),
  });
export const usePractice = (
  workspaceId: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    ...practiceQuery(workspaceId),
    enabled: options?.enabled,
    meta: queryMeta(options),
  });

/** A single batch of score summaries for all the topic's files. */
export const useWorkspaceAttempts = (workspaceId: string) =>
  useQuery({
    meta: queryMeta({ errorBoundary: false }),
    queryFn: () =>
      api.get<{ items: ItemAttempts[] }>(
        `/workspaces/${workspaceId}/study/attempts`
      ),
    queryKey: [...qk.study(workspaceId), 'attempts'],
    select: indexAttempts,
  });

const indexAttempts = ({ items }: { items: ItemAttempts[] }) =>
  new Map(items.map((item) => [item.materialId, item]));

/** The columns the assignments list sorts by on the server. */
export type AssignmentSort = 'title' | 'kind' | 'topic' | 'posted' | 'due';
export interface AssignmentListParams {
  /** Keep the closed ones. */
  closed: boolean;
  /** Keep the ones the caller has done. */
  done: boolean;
  /** Only graded quizzes or only assignments; none keeps both. */
  kind?: Assignment['kind'];
  /** Staff: only what waits on them, open or closed (a class's To grade). */
  pending?: boolean;
  /** A column's order, open ones still first; none is the page's own. */
  sort?: { ascending: boolean; by: AssignmentSort };
  /** Only those on one of these topics; none keeps all. */
  topics: string[];
}
/** A class's assignments, a page at a time (Epo 2026-11-13): all of them for
 * its owner and teaching assistants, a member's own otherwise; filtered and
 * ordered by the server. */
export const assignmentsQuery = (
  workspaceId: string,
  params: AssignmentListParams
) =>
  infiniteQueryOptions({
    getNextPageParam: (last: AssignmentList) => last.nextCursor || undefined,
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api.get<AssignmentList>(
        `/workspaces/${workspaceId}/assignments${listSearch(
          {
            closed: String(params.closed),
            dir: params.sort ? (params.sort.ascending ? 'asc' : 'desc') : '',
            done: String(params.done),
            kind: params.kind,
            pending: params.pending ? 'true' : undefined,
            sort: params.sort?.by,
            topic: params.topics,
          },
          pageParam
        )}`
      ),
    queryKey: [...qk.assignments(workspaceId), params],
  });
export const useAssignments = (
  workspaceId: string,
  params: AssignmentListParams,
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    ...assignmentsQuery(workspaceId, params),
    meta: queryMeta(options),
    placeholderData: keepPreviousData,
  });

export const assignmentQuery = (id: string) =>
  queryOptions({
    enabled: !!id,
    queryFn: () => api.get<Assignment>(`/assignments/${id}`),
    queryKey: qk.assignment(id),
    // A draft publishing while its canvas pictures are drawn shows its count,
    // and turns live after the last (Epo 2026-12-12).
    refetchInterval: (query) =>
      query.state.data?.manage?.publishing ? 3000 : false,
  });
export const useAssignment = (id: string, options?: QueryUiOptions) =>
  useQuery({ ...assignmentQuery(id), meta: queryMeta(options) });

/** The attempts whose answer rows a report read changed: their marks moved
 * (the AI's arrived, staff approved), so an open answer reads them anew. */
export function changedAttempts(
  before: AssignmentReport,
  after: AssignmentReport
) {
  const state = (row: AssignmentReport['answers'][number]) =>
    [row.waiting, row.aiMarked, row.aiAwarded, row.awarded, row.marking].join();
  const held = new Map(
    before.answers.map((row) => [`${row.attemptId}/${row.questionId}`, row])
  );
  const changed = new Set<string>();
  for (const row of after.answers) {
    const was = held.get(`${row.attemptId}/${row.questionId}`);
    if (!was || state(was) !== state(row)) changed.add(row.attemptId);
  }
  return changed;
}

/** How recent an attempt's read must be for a report read to take it as
 * current: a mark's answer lands just before the report read it starts. */
const HELD_ATTEMPT_MS = 1000;

export function useAssignmentReport(id: string, options?: QueryUiOptions) {
  const qc = useQueryClient();
  return useQuery({
    meta: queryMeta(options),
    queryFn: async () => {
      const before = qc.getQueryData<AssignmentReport>(qk.assignmentReport(id));
      const asked = Date.now();
      const after = await api.get<AssignmentReport>(
        `/assignments/${id}/report`
      );
      // Attempts keep their 5 minutes otherwise: one whose marks the report
      // says moved reads again, which the open grading pane is (Epo
      // 2026-11-19). One saved or read just before this read asked (a mark's
      // answer, useMarkAssignmentAnswer) already holds what moved.
      if (before)
        for (const attemptId of changedAttempts(before, after)) {
          const held = qc.getQueryState(qk.assignmentAttempt(attemptId));
          if (held && held.dataUpdatedAt >= asked - HELD_ATTEMPT_MS) continue;
          void qc.invalidateQueries({
            queryKey: qk.assignmentAttempt(attemptId),
          });
        }
      return after;
    },
    queryKey: qk.assignmentReport(id),
    // The AI marks in the background: its progress, and which answers and
    // members it holds, show while it does (Q729).
    refetchInterval: ({ state: { data } }) =>
      data?.marking ||
      data?.answers.some((row) => row.marking) ||
      data?.members.some((row) => row.marking)
        ? 3000
        : false,
  });
}

export const useAssignmentAttempt = (
  id: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    enabled: options?.enabled,
    meta: queryMeta(options),
    queryFn: () => api.get<AssignmentAttempt>(`/assignment-attempts/${id}`),
    queryKey: qk.assignmentAttempt(id),
    // Read again while a marking run holds it, until Marking… ends (Q729).
    refetchInterval: (query) => (query.state.data?.marking ? 3000 : false),
    // Every opening reads it afresh: a running attempt's answers and the clock
    // its timer counts from must not come from a cache. It holds typed answers,
    // so a refocus doesn't replace them.
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  });

/** After a write: the workspace's lists, the Dashboard and this assignment. A
 * task with no workspace (an empty id) shows on To do alone. */
function refreshAssignment(
  qc: ReturnType<typeof useQueryClient>,
  workspaceId: string,
  id?: string
) {
  return Promise.all([
    ...(workspaceId
      ? [
          qc.invalidateQueries({ queryKey: qk.study(workspaceId) }),
          qc.invalidateQueries({
            queryKey: qk.workspaceDashboard(workspaceId),
          }),
          // A graded quiz's quiz leaves the lists once its assignment owns it.
          qc.invalidateQueries({ queryKey: qk.materials(workspaceId) }),
          qc.invalidateQueries({ queryKey: qk.practice(workspaceId) }),
          qc.invalidateQueries({ queryKey: qk.recent }),
        ]
      : []),
    qc.invalidateQueries({ queryKey: qk.todo }),
    id
      ? qc.invalidateQueries({ queryKey: qk.assignment(id) })
      : Promise.resolve(),
  ]);
}

/** Makes an assignment in a class, from its staff. */
export function useCreateAssignment(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (body: AssignmentFormReq) =>
      api.post<Assignment>(`/workspaces/${workspaceId}/assignments`, body),
    onSuccess: () => refreshAssignment(qc, workspaceId),
  });
}

/** Existing quiz (Epo 2026-11-16): a copy of a workspace quiz, made with the
 * graded quiz's settings into a new graded quiz that owns it. */
export function useCopyQuizToGradedQuiz(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: ({
      gradedQuiz,
      quizId,
    }: {
      gradedQuiz: AssignmentFormReq;
      quizId: string;
    }) =>
      api.post<Copied<Assignment>>(`/quizzes/${quizId}/graded-copy`, {
        gradedQuiz,
      }),
    onSuccess: () => {
      invalidateFilmCopies(qc, workspaceId);
      return refreshAssignment(qc, workspaceId);
    },
  });
}

/** A graded quiz whose question paper is a workspace file (Epo 2026-11-20),
 * answered by upload and marked by hand out of `marks`. */
export function useMakeFileGradedQuiz(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: ({
      fileId,
      gradedQuiz,
    }: {
      fileId: string;
      /** Its `totalMarks` is what each hand-in is marked out of. */
      gradedQuiz: AssignmentFormReq;
    }) => api.post<Assignment>(`/files/${fileId}/graded-quiz`, { gradedQuiz }),
    onSuccess: () => refreshAssignment(qc, workspaceId),
  });
}

/** A graded quiz from a file's Change file (Epo 2026-11-20): answers and marks
 * stay. */
export function useChangePaperFile(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (fileId: string) =>
      api.put<Assignment>(`/assignments/${id}/paper-file`, { fileId }),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

/** A graded quiz made by a quiz maker (its `gradedQuiz`): the lists it joins. */
export function useRefreshAssignments(workspaceId: string) {
  const qc = useQueryClient();
  return () => refreshAssignment(qc, workspaceId);
}

export function useUpdateAssignment(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (body: AssignmentFormReq) =>
      api.put<Assignment>(`/assignments/${id}`, body),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

export function useDeleteAssignment(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/assignments/${id}`),
    onSuccess: () => refreshAssignment(qc, workspaceId),
  });
}

export function usePublishAssignment(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    // Publish says its own error (PublishButton).
    meta: { errorToast: false },
    mutationFn: () => api.post<Assignment>(`/assignments/${id}/publish`, {}),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

/** Stops a draft's publish while its canvas pictures are drawn: the draws
 * running finish, the rest are dropped, and it stays a draft. */
export function useCancelAssignmentPublishing(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del<Assignment>(`/assignments/${id}/publishing`),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

export function useRepublishAssignment(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<Assignment>(`/assignments/${id}/republish`, {}),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

export function useSetAssignmentClosed(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (closed: boolean) =>
      api.put<Assignment>(`/assignments/${id}/closed`, { closed }),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

/** Release grades on an assignment whose grades are shown by hand (T5). */
export function useReleaseAssignmentGrades(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post<Assignment>(`/assignments/${id}/release-grades`, {}),
    onSuccess: () => refreshAssignment(qc, workspaceId, id),
  });
}

/** Staff's grade for a member on a graded Assignment; no points clears it. */
export function useSetAssignmentGrade(workspaceId: string, id: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ points, userId }: { points?: number; userId: string }) =>
      api.put<void>(`/assignments/${id}/grades/${userId}`, { points }),
    onSettled: () => refreshAssignment(qc, workspaceId, id),
  });
}

export function useSetAssignmentDone(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ done, id }: { done: boolean; id: string }) =>
      api.put<void>(`/assignments/${id}/done`, { done }),
    onSettled: (_data, _error, { id }) =>
      refreshAssignment(qc, workspaceId, id),
  });
}

export interface TodoTickReq {
  /** Staff's tick on the answers waiting, not their own work. */
  approvals?: boolean;
  checked: boolean;
  id: string;
  /** A plain task: its tick is its done. */
  task: boolean;
  workspaceId: string;
}

/** To do ticks, sent together (Epo 2026-11-10). A plain task's is its done; a
 * quiz's, a hand-in's, or staff's on the answers waiting (`approvals`) only
 * takes the row off To do, and nothing is submitted or handed in. Every tick
 * goes out at once and one refresh follows the lot, so marking several rows
 * reads To do once. Any failure fails the call (one toast), after the rest
 * went through. */
export function useTodoTick() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (ticks: TodoTickReq[]) => {
      const sent = await Promise.allSettled(
        ticks.map(({ approvals, checked, id, task }) =>
          task
            ? api.put<void>(`/assignments/${id}/done`, { done: checked })
            : api.put<void>(`/assignments/${id}/todo-check`, {
                approvals,
                checked,
              })
        )
      );
      const failed = sent.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    },
    onSettled: (_data, _error, ticks) =>
      Promise.all([
        ...[...new Set(ticks.map((t) => t.workspaceId))].map((ws) =>
          refreshAssignment(qc, ws)
        ),
        ...ticks.map((t) =>
          qc.invalidateQueries({ queryKey: qk.assignment(t.id) })
        ),
      ]),
  });
}

/** Takes rows off the caller's Done tab (Epo 2026-11-10), nothing else
 * changing; resolves once To do has reread, so the rows don't flash back. */
export function useHideTodoDone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.post<void>('/todo/done/hide', { ids }),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.todo }),
  });
}

/** Its one caller reports a failure itself: no global toast. */
export function useStartAssignment(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    /** upload starts an attempt answered on paper (Upload file, mock S4). */
    mutationFn: ({ id, upload }: { id: string; upload?: boolean }) =>
      api.post<AssignmentAttempt>(
        `/assignments/${id}/start`,
        upload ? { upload } : {}
      ),
    onSuccess: (attempt) => {
      qc.setQueryData(qk.assignmentAttempt(attempt.id), attempt);
      return refreshAssignment(qc, workspaceId, attempt.assignmentId);
    },
  });
}

/** Saves a running attempt's answers: no toast, the page says Saved or not. */
export const saveAssignmentAnswers = (attemptId: string, answers: Answers) =>
  api.put<void>(`/assignment-attempts/${attemptId}/answers`, {
    answers: answersForSave(answers),
  });

/** Stores a drawing part's board and image with Done; the answer is its id. */
export const saveAssignmentDrawing = (
  attemptId: string,
  partId: string,
  value: DrawingValue
) =>
  drawingUpload(value)
    .then((upload) =>
      api.put<{ id: string }>(
        `/assignment-attempts/${attemptId}/drawings/${encodeURIComponent(partId)}`,
        upload
      )
    )
    .then(({ id }) => {
      // Its id is the same across Dones, its board and picture links are not.
      forgetDrawingBoards([id]);
      return id;
    });

/** Forgets a drawing part's stored drawing (Done on an emptied board). */
export const deleteAssignmentDrawing = (attemptId: string, partId: string) =>
  api.del<void>(
    `/assignment-attempts/${attemptId}/drawings/${encodeURIComponent(partId)}`
  );

/** Files › Canvas: the caller's marked drawings, newest first. Lazy, like the
 * Trash tab; secondary, so it renders its own error state. */
export const useMarkedDrawings = (
  enabled: boolean,
  filter: ListFilterParams = {}
) =>
  useInfiniteQuery({
    enabled,
    getNextPageParam: (last: MarkedDrawings) => last.nextCursor || undefined,
    initialPageParam: '',
    meta: { errorBoundary: false },
    queryFn: ({ pageParam }: { pageParam: string }) => {
      const params = new URLSearchParams();
      setListFilter(params, filter);
      if (pageParam) params.set('cursor', pageParam);
      const query = params.toString();
      return api.get<MarkedDrawings>(`/drawings${query ? `?${query}` : ''}`);
    },
    queryKey: [...qk.drawings, filter],
  });

function invalidateAfterDrawingDelete(qc: QueryClient, ids: string[] | null) {
  forgetDrawingBoards(ids);
  qc.invalidateQueries({ queryKey: qk.drawings });
  qc.invalidateQueries({ queryKey: qk.billing });
}

/** Delete one marked drawing; its marks stay. */
export function useDeleteDrawing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<{ deleted: number }>(`/drawings/${id}`),
    onSuccess: (_out, id) => invalidateAfterDrawingDelete(qc, [id]),
  });
}

/** Delete every marked drawing the caller pays for. */
export function useDeleteAllDrawings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del<{ deleted: number }>('/drawings'),
    onSuccess: () => invalidateAfterDrawingDelete(qc, null),
  });
}

/** Remove a file from the member's running paper. */
export function useRemovePaperFile(attemptId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (fileId: string) =>
      api.del(`/assignment-attempts/${attemptId}/paper/${fileId}`),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.assignmentAttempt(attemptId) }),
  });
}

/** Whose files: a paper's attempt, or the member's hand-in on an unmarked
 * assignment (S3). */
export type SubmissionOf = { attemptId: string } | { handInId: string };

const submissionFilePath = (of: SubmissionOf, fileId: string) =>
  'attemptId' in of
    ? `/assignment-attempts/${of.attemptId}/paper/${fileId}`
    : `/assignments/${of.handInId}/hand-in/${fileId}`;

/** Remove a file from the member's open hand-in. */
export function useRemoveHandInFile(assignmentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (fileId: string) =>
      api.del(submissionFilePath({ handInId: assignmentId }, fileId)),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.assignment(assignmentId) }),
  });
}

export interface SubmissionFileParams {
  /** Only these assignments' submissions; none keeps all. */
  assignments: string[];
  /** Staff: only these members' submissions; none keeps all. */
  members: string[];
}
/** A class's Submission files tab (Epo 2026-12-02, S1), a page at a time:
 * every member's submissions with files for its staff, a member's own
 * otherwise, newest assignment first. */
export const submissionFilesQuery = (
  workspaceId: string,
  params: SubmissionFileParams
) =>
  infiniteQueryOptions({
    getNextPageParam: (last: SubmissionPage) => last.nextCursor || undefined,
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api.get<SubmissionPage>(
        `/workspaces/${workspaceId}/submission-files${listSearch(
          { assignment: params.assignments, member: params.members },
          pageParam
        )}`
      ),
    queryKey: [...qk.submissionFiles(workspaceId), params],
  });
export const useSubmissionFiles = (
  workspaceId: string,
  params: SubmissionFileParams,
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    ...submissionFilesQuery(workspaceId, params),
    meta: queryMeta(options),
    placeholderData: keepPreviousData,
  });

/** Staff delete a whole submission's files into a trash no page lists (Epo
 * 2026-12-02, S1); they leave the tab, Grading and the member's page. */
export function useDeleteSubmission(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (row: Submission) =>
      api.del(
        `/workspaces/${workspaceId}/submission-files/${row.assignmentId}/${row.memberId}`
      ),
    onSuccess: (_, row) =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.submissionFiles(workspaceId) }),
        qc.invalidateQueries({ queryKey: qk.assignment(row.assignmentId) }),
        row.attemptId &&
          qc.invalidateQueries({
            queryKey: qk.assignmentAttempt(row.attemptId),
          }),
      ]),
  });
}

/** A paper or hand-in file's links, for its member or the class's staff. */
/** A paper's or hand-in's file, signed for a few minutes (`B2_LINK_TTL`): the
 * URL itself shows a PDF or photo in the browser and downloads anything else.
 * Fresh until half a minute before it expires, so a click never gets a dead
 * one; a mounted view keeps the bytes it already loaded. */
export const paperFileLinksQuery = (of: SubmissionOf, fileId: string) =>
  queryOptions({
    meta: { errorBoundary: false },
    queryFn: () =>
      api.get<FileLinks>(`${submissionFilePath(of, fileId)}/links`),
    queryKey: ['paperFileLinks', of, fileId] as const,
    staleTime: (query) => {
      const at = query.state.data?.expiresAt;
      return at ? Math.max(0, Date.parse(at) - Date.now() - 30_000) : 0;
    },
  });

export const usePaperFileLinks = (of: SubmissionOf, fileId: string) =>
  useQuery(paperFileLinksQuery(of, fileId));

/** Store the PDF copy staff mark a Word submission on (mock
 * B6H1Z7o4byVFBVyCRSUK3B C1); its links then sign it as their preview. A
 * browser that lost the race (marked_copy_taken) reads the stored one the
 * same way. Its one caller reports a failure itself: no global toast. */
export function useStoreMarkedCopy(of: SubmissionOf, fileId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (pdf: Blob) =>
      api.postBlob<void>(`/files/${fileId}/marked-copy`, pdf),
    onSettled: () =>
      qc.invalidateQueries({
        queryKey: paperFileLinksQuery(of, fileId).queryKey,
      }),
  });
}

/** Delete one hand-in file left unhanded when its assignment closed; handed-in
 * files stay (Epo 2026-11-25). Submissions are charged to no one, so storage
 * reads the same after. */
export function useDeletePaper() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del<void>(`/papers/${id}`),
    onSuccess: (_data, id) => {
      dropPagedRows<Item>(
        qc,
        qk.itemsRoot,
        (row) => row.type === 'submission' && row.submission.id === id
      );
      invalidateItemLists(qc, qk.itemsRoot);
    },
  });
}

/** Its one caller reports a failure itself: no global toast. */
export function useSubmitAssignmentAttempt(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: ({ answers, id }: { answers: Answers; id: string }) =>
      api.post<AssignmentAttempt>(`/assignment-attempts/${id}/submit`, {
        answers: answersForSave(answers),
      }),
    onSuccess: (attempt) => {
      qc.setQueryData(qk.assignmentAttempt(attempt.id), attempt);
      return refreshAssignment(qc, workspaceId, attempt.assignmentId);
    },
  });
}

/** After a submit locked the code: runs the attempt's waiting coding parts on
 * their hidden inputs in this browser and sends the outputs, which the server
 * marks once. A run that fails leaves its part waiting for staff: no toast. */
export function useSendCodingResults() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: async (attempt: AssignmentAttempt) => {
      const outputs = await codingOutputs(attempt.answers as Answers, () =>
        api.get(`/assignment-attempts/${attempt.id}/coding-inputs`)
      );
      if (!Object.keys(outputs).length) return attempt;
      return api.post<AssignmentAttempt>(
        `/assignment-attempts/${attempt.id}/coding-results`,
        { outputs }
      );
    },
    onSuccess: (attempt) => {
      qc.setQueryData(qk.assignmentAttempt(attempt.id), attempt);
      return refreshAssignment(qc, attempt.workspaceId, attempt.assignmentId);
    },
  });
}

export function useMarkAssignmentAnswer(
  workspaceId: string,
  assignmentId: string
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      attemptId,
      mark,
    }: {
      attemptId: string;
      mark: AssignmentMark;
    }) =>
      api.post<AssignmentAttempt>(
        `/assignment-attempts/${attemptId}/marks`,
        mark
      ),
    // The answer is the attempt as marked. A mark also moves the report's rows
    // and totals, the assignment's staff counts and the members' overall
    // marks, read again here. To do and the class's assignment lists follow
    // the stream's `todo` event, which the server sends staff on every mark;
    // the rest of study is read again when next shown.
    onSuccess: (attempt) => {
      qc.setQueryData(qk.assignmentAttempt(attempt.id), attempt);
      if (workspaceId)
        qc.invalidateQueries({
          queryKey: qk.study(workspaceId),
          refetchType: 'none',
        });
      return Promise.all([
        qc.invalidateQueries({ queryKey: qk.assignmentReport(assignmentId) }),
        // The assignment alone: its report sits under its key.
        qc.invalidateQueries({
          exact: true,
          queryKey: qk.assignment(assignmentId),
        }),
        workspaceId
          ? qc.invalidateQueries({
              queryKey: qk.membersProgress(workspaceId),
            })
          : undefined,
      ]);
    },
  });
}

/** Runs the AI over the answers still waiting, in the background. */
export function useMarkAssignmentWithAI(assignmentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api.post<{ total: number }>(`/assignments/${assignmentId}/mark-with-ai`),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: qk.assignmentReport(assignmentId) }),
  });
}

/** Has the AI grade one question of a member's answers again, on the
 * caller's credits; the attempt reads Marking… until it lands. */
export function useRegradeAssignmentQuestion(
  workspaceId: string,
  assignmentId: string
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      attemptId,
      questionId,
    }: {
      attemptId: string;
      questionId: string;
    }) =>
      api.post<AssignmentAttempt>(`/assignment-attempts/${attemptId}/regrade`, {
        questionId,
      }),
    onSuccess: (attempt) => {
      qc.setQueryData(qk.assignmentAttempt(attempt.id), attempt);
      return Promise.all([
        refreshAssignment(qc, workspaceId, assignmentId),
        qc.invalidateQueries({ queryKey: qk.assignmentReport(assignmentId) }),
      ]);
    },
  });
}

/** Approves every AI mark on one question. */
export function useApproveAssignmentAIMarks(
  workspaceId: string,
  assignmentId: string
) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (questionId: string) =>
      api.post<{ approved: number }>(
        `/assignments/${assignmentId}/approve-ai-marks`,
        { questionId }
      ),
    onSuccess: () =>
      Promise.all([
        refreshAssignment(qc, workspaceId, assignmentId),
        qc.invalidateQueries({ queryKey: qk.assignmentReport(assignmentId) }),
        // Each answer's pane read its attempt before these marks.
        qc.invalidateQueries({ queryKey: ['assignment-attempt'] }),
      ]),
  });
}

/** Refreshes Practice and review after practice in `workspaceId`, or in every
 * workspace when the caller does not know which. */
export function invalidateStudy(
  qc: ReturnType<typeof useQueryClient>,
  workspaceId?: string
) {
  // qk.study, qk.practice and qk.workspaceReview: ['workspace', id,
  // 'study' | 'review', ...].
  return Promise.all([
    qc.invalidateQueries({
      predicate: ({ queryKey: [scope, id, kind] }) =>
        scope === 'workspace' &&
        (!workspaceId || id === workspaceId) &&
        (kind === 'study' || kind === 'review'),
    }),
    qc.invalidateQueries({ queryKey: qk.reviewRoot }),
  ]);
}

/** A new review session: a suggestion's items, or the whole workspace's
 * without a mode. Fetched fresh for each session. */
export const workspaceReviewQuery = (workspaceId: string, start: ReviewStart) =>
  queryOptions({
    queryFn: () =>
      api.get<ReviewSession>(
        `/workspaces/${workspaceId}/review${listSearch({ ...start, count: start.count ? String(start.count) : undefined }, '')}`
      ),
    queryKey: qk.workspaceReview(workspaceId, start),
    staleTime: 0,
  });
export const useWorkspaceReview = (
  workspaceId: string,
  start: ReviewStart,
  options?: QueryUiOptions & { enabled?: boolean; keepPrevious?: boolean }
) =>
  useQuery({
    ...workspaceReviewQuery(workspaceId, start),
    enabled: options?.enabled,
    meta: queryMeta(options),
    placeholderData: options?.keepPrevious ? keepPreviousData : undefined,
    // The batch on screen is the session: a refocus must not redraw it.
    refetchOnWindowFocus: false,
  });

/** An unfinished session's items still to answer, for Continue. */
export const useResumeReviewSession = (
  sessionId: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    enabled: options?.enabled,
    meta: queryMeta(options),
    queryFn: () => api.get<ReviewSession>(`/review/sessions/${sessionId}`),
    queryKey: qk.reviewSession(sessionId),
    staleTime: 0,
  });

/** A session's result page, finished or just ended. */
export const useReviewResult = (
  sessionId: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    enabled: options?.enabled,
    meta: queryMeta(options),
    queryFn: () =>
      api.get<ReviewResult>(`/review/sessions/${sessionId}/result`),
    queryKey: qk.reviewResult(sessionId),
  });

/** Ends a session before its last item (Done). */
export function useFinishReviewSession() {
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (sessionId: string) =>
      api.post<void>(`/review/sessions/${sessionId}/finish`),
  });
}

/** Learning → Overview: what to do next across workspaces, how each stands. */
export const learningOverviewQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<LearningOverview>('/learning/overview'),
    queryKey: qk.learningOverview,
  });
export const useLearningOverview = (options?: QueryUiOptions) =>
  useQuery({ ...learningOverviewQuery(), meta: queryMeta(options) });

/** To do goes stale in 15 s and rereads on focus (Epo 2026-11-08), so work a
 * No late due date closed (no event) leaves soon. */
const todoFresh = { refetchOnWindowFocus: true, staleTime: 15_000 } as const;

/** The To do page: each class's Dashboard To do, across the viewer's classes. */
export const todoQuery = () =>
  queryOptions({
    ...persisted,
    ...todoFresh,
    queryFn: () => api.get<TodoList>('/todo'),
    queryKey: qk.todo,
  });
export const useTodo = (options?: QueryUiOptions) =>
  useQuery({ ...todoQuery(), meta: queryMeta(options) });

export interface TodoDoneParams {
  dir?: 'asc';
  type?: string[];
}
/** The To do page's Done tab (Epo 2026-11-08): work given to the viewer that
 * they finished or that closed, sorted and filtered by the server, a page at a
 * time. Under qk.todo, so whatever refreshes To do refreshes it. */
export const useTodoDone = (params: TodoDoneParams, enabled: boolean) =>
  useInfiniteQuery({
    enabled,
    getNextPageParam: (last: TodoDonePage) => last.nextCursor || undefined,
    initialPageParam: '',
    meta: { errorBoundary: false },
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }) =>
      api.get<TodoDonePage>(
        `/todo/done${listSearch({ ...params }, pageParam)}`
      ),
    queryKey: qk.todoDone(params),
    ...todoFresh,
  });

/** How many questions a practice group holds, for its start dialog. */
export const useStudyQuestionCount = (
  workspaceId: string,
  group: ReviewStart['group'],
  topicId?: string
) =>
  useQuery({
    meta: queryMeta({ errorBoundary: false }),
    queryFn: () =>
      api.get<{ total: number }>(
        `/workspaces/${workspaceId}/study/question-count${listSearch({ group, topicId }, '')}`
      ),
    queryKey: [...qk.study(workspaceId), 'question-count', group, topicId],
  });

/** Study's Overview Topics: the caller's own standing per topic. */
export const studyTopicsQuery = (workspaceId: string) =>
  queryOptions({
    queryFn: () =>
      api.get<StudyTopics>(`/workspaces/${workspaceId}/study/topics`),
    queryKey: qk.studyTopics(workspaceId),
  });
export const useStudyTopics = (
  workspaceId: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    ...studyTopicsQuery(workspaceId),
    enabled: options?.enabled,
    meta: queryMeta(options),
  });

/** Which questions a topic questions page lists: a topic's, Other files' or
 * Frequently wrong's. */
export type QuestionsList =
  | { list: 'topic'; topicId: string }
  | { list: 'others' | 'wrong' };

/** A topic questions page: each question with the caller's latest result, or
 * a member's for a class's staff (read only). */
export const studyQuestionsQuery = (
  workspaceId: string,
  list: QuestionsList,
  memberId?: string
) =>
  queryOptions({
    queryFn: () =>
      api.get<{ questions: StudyQuestion[] }>(
        `/workspaces/${workspaceId}/study/${memberId ? `members/${encodeURIComponent(memberId)}/` : ''}questions${listSearch(
          {
            list: list.list,
            topicId: list.list === 'topic' ? list.topicId : undefined,
          },
          ''
        )}`
      ),
    queryKey: [
      ...qk.study(workspaceId),
      'questions',
      memberId ?? null,
      list.list,
      list.list === 'topic' ? list.topicId : null,
    ],
  });
export const useStudyQuestions = (
  workspaceId: string,
  list: QuestionsList,
  memberId?: string,
  options?: QueryUiOptions
) =>
  useQuery({
    ...studyQuestionsQuery(workspaceId, list, memberId),
    meta: queryMeta(options),
  });

/** A member's latest answer to a question their lists show answered, for a
 * class's staff. */
export const useMemberAnswer = (
  workspaceId: string,
  memberId: string,
  q: Pick<StudyQuestion, 'materialId' | 'questionId'>,
  options?: QueryUiOptions
) =>
  useQuery({
    meta: queryMeta(options),
    queryFn: () =>
      api.get<MemberAnswer>(
        `/workspaces/${workspaceId}/study/members/${encodeURIComponent(memberId)}/answers/${encodeURIComponent(q.materialId)}/${encodeURIComponent(q.questionId)}`
      ),
    queryKey: [
      ...qk.study(workspaceId),
      'answer',
      memberId,
      q.materialId,
      q.questionId,
    ],
  });

/** Study → Members: each member's line, for a class's owner and teaching
 * assistants. */
export const membersProgressQuery = (workspaceId: string) =>
  queryOptions({
    queryFn: () =>
      api.get<MembersProgress>(`/workspaces/${workspaceId}/study/members`),
    queryKey: qk.membersProgress(workspaceId),
  });
export const useMembersProgress = (
  workspaceId: string,
  options?: QueryUiOptions,
  enabled = true
) =>
  useQuery({
    ...membersProgressQuery(workspaceId),
    enabled,
    meta: queryMeta(options),
  });

/** A member's profile on Study → Members (board G2). */
export const useMemberProfile = (
  workspaceId: string,
  memberId: string,
  options?: QueryUiOptions & { enabled?: boolean }
) =>
  useQuery({
    enabled: options?.enabled,
    meta: queryMeta(options),
    queryFn: () =>
      api.get<MemberProfile>(
        `/workspaces/${workspaceId}/study/members/${encodeURIComponent(memberId)}`
      ),
    queryKey: qk.memberProfile(workspaceId, memberId),
  });

const HISTORY_PAGE = 30;
/** Learning → History: revisions and quiz and flashcard attempts together,
 * newest first by default. */
export const historyQuery = (params: HistoryParams = {}) => ({
  getNextPageParam: (
    last: { items: HistoryRow[]; more: boolean },
    pages: unknown[]
  ) => (last.more ? pages.length * HISTORY_PAGE : undefined),
  initialPageParam: 0,
  queryFn: ({ pageParam }: { pageParam: number }) =>
    api.get<{ items: HistoryRow[]; more: boolean }>(
      `/learning/history${listSearch(
        {
          dir: params.dir,
          kind: params.kinds,
          limit: String(HISTORY_PAGE),
          materialId: params.materialId,
          offset: pageParam ? String(pageParam) : undefined,
          sort: params.sort,
          status: params.statuses,
          workspaceId: params.workspaceIds,
        },
        ''
      )}`
    ),
  queryKey: qk.history(params),
});
export const useStudyHistory = (
  params: HistoryParams = {},
  options?: QueryUiOptions
) =>
  useInfiniteQuery({
    ...historyQuery(params),
    meta: queryMeta(options),
    placeholderData: keepPreviousData,
  });

/** Study's Continue, or one workspace's: the newest revisions and tries that
 * can go on, left within the week. */
export const continueQuery = (workspaceId?: string) =>
  queryOptions({
    // Stored with the Overview it sits above, so a revisit draws both at once.
    ...persisted,
    queryFn: () =>
      api
        .get<{ items: HistoryRow[] }>(
          `/learning/continue${listSearch({ workspaceId }, '')}`
        )
        .then((body) => body.items),
    queryKey: qk.continue(workspaceId),
  });
export const useContinue = (workspaceId?: string) =>
  useQuery(continueQuery(workspaceId));

/** Removes a row from Continue at once, here and in its workspace, and puts
 * it back if the server refuses. History keeps it. */
export function useHideContinue() {
  const qc = useQueryClient();
  return useMutation<
    void,
    Error,
    Pick<HistoryRow, 'id' | 'kind'>,
    [QueryKey, HistoryRow[] | undefined][]
  >({
    mutationFn: (row) =>
      api.del<void>(
        `/learning/continue/${row.kind}/${encodeURIComponent(row.id)}`
      ),
    onError: (_err, _row, before) => {
      for (const [key, data] of before ?? []) qc.setQueryData(key, data);
    },
    onMutate: async (row) => {
      await qc.cancelQueries({ queryKey: qk.continueRoot });
      const before = qc.getQueriesData<HistoryRow[]>({
        queryKey: qk.continueRoot,
      });
      qc.setQueriesData<HistoryRow[]>({ queryKey: qk.continueRoot }, (rows) =>
        rows?.filter((r) => !(r.id === row.id && r.kind === row.kind))
      );
      return before;
    },
    // A fourth row may move up, and What to do next may now offer the topic.
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.continueRoot }),
        qc.invalidateQueries({ queryKey: qk.learningOverview }),
      ]),
  });
}

/** Records one rating; the study page toasts a failure once. Each rating
 * refreshes `workspaceId`'s progress, or every workspace's when omitted; a
 * review session passes `null` and refreshes once it ends. */
export function useRateReviewItem(workspaceId?: string | null) {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorToast: false },
    mutationFn: (body: RateReviewItemReq) =>
      api.post<void>('/review/ratings', body),
    onSuccess: (_d, body) => {
      if (body.attempt) qc.invalidateQueries({ queryKey: qk.historyRoot });
      if (workspaceId !== null) void invalidateStudy(qc, workspaceId);
    },
  });
}

/* ---------------- schedule ---------------- */
export const eventsQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<CalendarEvent[]>('/events'),
    queryKey: qk.events,
  });
export const useEvents = (options?: QueryUiOptions) =>
  useQuery({ ...eventsQuery(), meta: queryMeta(options) });

export const labelsQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<Label[]>('/labels'),
    queryKey: qk.labels,
  });
export const useLabels = (options?: QueryUiOptions) =>
  useQuery({ ...labelsQuery(), meta: queryMeta(options) });
export function useUpdateLabel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateLabelReq & { id: string }) =>
      api.patch<Label>(`/labels/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.labels }),
  });
}
export function useDeleteLabel() {
  const qc = useQueryClient();
  return useMutation({
    // A label that is already gone counts as deleted: no toast, the list
    // refreshes (Epo 2026-10-21).
    mutationFn: async (id: string) => {
      try {
        await api.del<void>(`/labels/${id}`);
      } catch (error) {
        if (!(isApiError(error) && error.status === 404)) throw error;
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.labels });
      qc.invalidateQueries({ queryKey: qk.events });
    },
  });
}
export function useCreateEvent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateEventReq) =>
      api.post<CalendarEvent>('/events', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.events }),
  });
}
export function useUpdateEvent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateEventReq & { id: string }) =>
      api.patch<CalendarEvent>(`/events/${id}`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.events }),
  });
}

/* ---------------- tasks ---------------- */
export const tasksQuery = () =>
  queryOptions({
    ...persisted,
    queryFn: () => api.get<Task[]>('/tasks'),
    queryKey: qk.tasks,
  });
export const useTasks = (options?: QueryUiOptions) =>
  useQuery({ ...tasksQuery(), meta: queryMeta(options) });

interface TasksMutationContext {
  prev?: Task[];
}

function patchTasksCache(
  qc: ReturnType<typeof useQueryClient>,
  mutate: (tasks: Task[]) => Task[]
) {
  const prev = qc.getQueryData<Task[]>(qk.tasks);
  if (prev) qc.setQueryData<Task[]>(qk.tasks, mutate(prev));
  return prev;
}

export function useToggleTask() {
  const qc = useQueryClient();
  return useMutation<
    Task,
    Error,
    { id: string; done: boolean },
    TasksMutationContext
  >({
    meta: { errorToast: false },
    mutationFn: ({ id, done }) => api.patch<Task>(`/tasks/${id}`, { done }),
    mutationKey: qk.tasks,
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.tasks, ctx.prev);
    },
    onMutate: async ({ id, done }) => {
      await qc.cancelQueries({ queryKey: qk.tasks });
      const prev = patchTasksCache(qc, (tasks) =>
        tasks.map((t) => (t.id === id ? { ...t, done } : t))
      );
      return { prev };
    },
    onSettled: () =>
      refetchIfLast(qc, qk.tasks, () =>
        qc.invalidateQueries({ queryKey: qk.tasks })
      ),
  });
}
export function useUpdateTask() {
  const qc = useQueryClient();
  return useMutation<
    Task,
    Error,
    UpdateTaskReq & { id: string },
    TasksMutationContext
  >({
    meta: { errorToast: false },
    mutationFn: ({ id, ...patch }) => api.patch<Task>(`/tasks/${id}`, patch),
    mutationKey: qk.tasks,
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.tasks, ctx.prev);
    },
    onMutate: async ({ id, ...patch }) => {
      await qc.cancelQueries({ queryKey: qk.tasks });
      const prev = patchTasksCache(qc, (tasks) =>
        tasks.map((t) => (t.id === id ? { ...t, ...patch } : t))
      );
      return { prev };
    },
    onSettled: () =>
      refetchIfLast(qc, qk.tasks, () =>
        qc.invalidateQueries({ queryKey: qk.tasks })
      ),
  });
}
export function useDeleteTask() {
  const qc = useQueryClient();
  return useMutation<void, Error, string, TasksMutationContext>({
    meta: { errorToast: false },
    mutationFn: (id) => api.del<void>(`/tasks/${id}`),
    mutationKey: qk.tasks,
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.tasks, ctx.prev);
    },
    onMutate: async (id) => {
      await qc.cancelQueries({ queryKey: qk.tasks });
      const prev = patchTasksCache(qc, (tasks) =>
        tasks.filter((t) => t.id !== id)
      );
      return { prev };
    },
    onSettled: () =>
      refetchIfLast(qc, qk.tasks, () =>
        qc.invalidateQueries({ queryKey: qk.tasks })
      ),
  });
}

/* ---------------- explore ---------------- */
/** Explore (Epo 2026-12-03): one kind or all of them, newest first unless
 * `sort` says otherwise, 50 a page unless `limit` says fewer; `author` keeps
 * one account's. The list without a query is kept across visits, searches
 * are not. */
export const exploreQuery = (params: ExploreParams) =>
  infiniteQueryOptions({
    ...(params.q ? {} : persisted),
    getNextPageParam: (last: ExplorePage) => last.nextCursor || undefined,
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) =>
      api.get<ExplorePage>(
        `/explore${listSearch(
          {
            author: params.author,
            kind: params.kind,
            limit: params.limit ? String(params.limit) : undefined,
            q: params.q,
            sort: params.sort,
          },
          pageParam
        )}`,
        { signal }
      ),
    queryKey: qk.explore(params),
  });
/** `enabled` false while Explore is off (a public bank's More from). */
export const useExplore = (params: ExploreParams, enabled = true) =>
  useInfiniteQuery({
    ...exploreQuery(params),
    enabled,
    meta: { errorBoundary: false },
  });

/* ---------------- sharing & cloning ---------------- */

/** Deep-copy a shared workspace (topics, files, materials and — via the
 * pipeline — the parsed knowledge graph) into the caller's account, under the
 * name, description, icon, tags and cover in `body`. */
export function useCloneWorkspace(options?: MutationUiOptions) {
  const qc = useQueryClient();
  return useMutation({
    meta: mutationMeta(options),
    mutationFn: ({ id, body }: { id: string; body: CreateWorkspaceReq }) =>
      api.post<CloneWorkspaceResult>(`/workspaces/${id}/clone`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workspaces'] });
      invalidateOwnedMaterials(qc);
    },
  });
}

/** Rename or recolor flashcards without touching Plate content. */
export function useUpdateFlashcardSet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: UpdateFlashcardSetReq & { id: string }) =>
      api.patch<FlashcardSet>(`/flashcards/${id}/metadata`, body),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: qk.flashcardSet(v.id) });
      invalidateAllMaterials(qc);
    },
  });
}

export function useUpdateFlashcardSetSharing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      ...body
    }: UpdateStandaloneSharingReq & { id: string }) =>
      api.patch<FlashcardSet>(`/flashcards/${id}/sharing`, body),
    onSuccess: (_d, v) => {
      qc.invalidateQueries({ queryKey: qk.flashcardSet(v.id) });
      invalidateAllMaterials(qc);
      qc.invalidateQueries({ queryKey: qk.exploreAll });
    },
  });
}
