/**
 * Thin fetch wrapper around the API. One base URL so the real
 * backend can be dropped in later by changing `API_BASE`.
 */
import { authHeaders, USE_MSW } from './auth';
import type { ExploreParams, Material, SourceFile } from './types';

export const API_BASE = '/api';

export interface ApiErrorBody {
  code?: string;
  detail?: string;
  message?: string;
  /** The request's trace id, on the gateway's generic 5xx answer. */
  traceId?: string;
  [key: string]: unknown;
}

/** Typed HTTP failure so callers can branch on status (404 private, 401, …). */
export class ApiError extends Error {
  readonly body: ApiErrorBody | null;
  readonly code: string | null;
  readonly status: number;
  readonly statusText: string;
  /** The failed request's trace id, which error screens show for support. */
  readonly traceId: string | null;

  constructor(
    status: number,
    statusText: string,
    detail?: string,
    body: ApiErrorBody | null = null,
    traceId: string | null = body?.traceId ?? null
  ) {
    super(`${status} ${statusText}${detail ? ` — ${detail}` : ''}`);
    this.name = 'ApiError';
    this.body = body;
    this.code = body?.code ?? null;
    this.status = status;
    this.statusText = statusText;
    this.traceId = traceId;
  }
}

export function isApiError(err: unknown): err is ApiError {
  return err instanceof ApiError;
}

/** A check of a question with no answers configured: a live quiz holds it, and
 * only complete questions are marked (D4, Epo 2026-11-05). */
export function isNoAnswersError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'question_no_answers';
}

export function isStorageQuotaError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'storage_quota_exceeded';
}

export function isCreditsExhaustedError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'llm_credits_exhausted';
}

export function isTooManyIngestLeasesError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'too_many_ingest_leases';
}

export function isFileLimitError(err: unknown): err is ApiError {
  return (
    isApiError(err) &&
    (err.code === 'files_limit_exceeded' || err.code === 'files_batch_exceeded')
  );
}

export function isWorkspaceLimitError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'workspace_limit_exceeded';
}

export function isModelUnavailableError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'model_unavailable';
}

/** The pipeline's retry budget met a busy provider or a full per-model gate. */
export function isProviderBusyError(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'provider_busy';
}

/** The stored document exists but the server could not decode it. Distinct from
 * a missing material, which the UI reports as deleted. */
export function isMaterialContentUnreadable(err: unknown): err is ApiError {
  return isApiError(err) && err.code === 'material_content_unreadable';
}

/** A trashed item this person could read were it not trashed: the server's
 * 410 `item_deleted` with its name and kind (Epo 2026-11-20, Q41), which
 * tells deleted apart from no access (the non-disclosing 404). */
export interface DeletedItem {
  /** A material's kind, or a file's (its name gives the format). */
  kind: Material['kind'] | SourceFile['kind'];
  /** A material's title, or a file's name. */
  name: string;
}

export function deletedItemOf(err: unknown): DeletedItem | null {
  if (!(isApiError(err) && err.status === 410 && err.code === 'item_deleted'))
    return null;
  const { kind, name } = err.body ?? {};
  return typeof kind === 'string' && typeof name === 'string'
    ? { kind: kind as DeletedItem['kind'], name }
    : null;
}

const ACCOUNT_FORBIDDEN_CODES = new Set([
  'account_deleted',
  'account_suspended',
  'account_deletion_pending',
  'account_over_quota',
  'account_locked',
]);

/** Auth middleware / write gates refuse the session or mutation. */
export function isAccountForbiddenError(err: unknown): err is ApiError {
  return (
    isApiError(err) &&
    err.status === 403 &&
    !!err.code &&
    ACCOUNT_FORBIDDEN_CODES.has(err.code)
  );
}

export function isAccountBlockingError(err: unknown): err is ApiError {
  return (
    isApiError(err) &&
    err.status === 403 &&
    (err.code === 'account_suspended' ||
      err.code === 'account_deleted' ||
      err.code === 'account_deletion_pending')
  );
}

const ERROR_CODE = /^[a-z][a-z0-9_]*$/;

export function parseErrorBody(value: unknown): ApiErrorBody | null {
  if (typeof value !== 'object' || value === null) return null;
  const body = value as ApiErrorBody & {
    errors?: Array<{ message?: string; value?: unknown }>;
  };
  // Huma packs machine codes in errors[].message; validation messages are
  // prose, so only a snake_case message is a code.
  const coded = body.errors?.find(
    (error) =>
      typeof error.message === 'string' && ERROR_CODE.test(error.message)
  );
  if (!coded?.message) return body;
  const details =
    typeof coded.value === 'object' && coded.value !== null ? coded.value : {};
  return { ...body, ...details, code: coded.message };
}

function errorDetail(body: ApiErrorBody | null) {
  return body?.message ?? body?.detail;
}

/** A failed request's trace id: the gateway's answer, else the id it echoed
 * (`X-Request-Id`), else the one this request sent (a proxy answered). */
function failedTraceId(
  body: ApiErrorBody | null,
  requestId: string | null,
  sent: Record<string, string>
): string | null {
  return body?.traceId ?? requestId ?? sent.traceparent?.split('-')[1] ?? null;
}

/** A failed fetch's ApiError. */
async function fetchError(res: Response, sent: Record<string, string>) {
  let body: ApiErrorBody | null = null;
  try {
    body = parseErrorBody(await res.json());
  } catch {
    /* ignore */
  }
  return new ApiError(
    res.status,
    res.statusText,
    errorDetail(body),
    body,
    failedTraceId(body, res.headers.get('X-Request-Id'), sent)
  );
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const auth = await authHeaders();
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...auth,
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) throw await fetchError(res, auth);
  if (res.status === 204) return undefined as T;
  const body = await res.text();
  return (body ? JSON.parse(body) : undefined) as T;
}

/** Sends a body over XHR so callers can report byte-level progress and
 * cancel the request in flight. */
function sendWithProgress<T>(
  method: string,
  url: string,
  headers: Record<string, string>,
  body: XMLHttpRequestBodyInit,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', abort);
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const succeed = (value: T) => {
      cleanup();
      onProgress?.(100);
      resolve(value);
    };

    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers))
      xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable)
        onProgress?.(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        let body: ApiErrorBody | null = null;
        try {
          body = parseErrorBody(JSON.parse(xhr.responseText));
        } catch {
          /* ignore */
        }
        fail(
          new ApiError(
            xhr.status,
            xhr.statusText,
            errorDetail(body),
            body,
            failedTraceId(body, xhr.getResponseHeader('X-Request-Id'), headers)
          )
        );
        return;
      }
      if (xhr.status === 204 || !xhr.responseText) {
        succeed(undefined as T);
        return;
      }
      try {
        succeed(JSON.parse(xhr.responseText) as T);
      } catch (error) {
        fail(
          error instanceof Error ? error : new Error('Invalid JSON response')
        );
      }
    };
    xhr.onerror = () => fail(new Error('Upload failed: network error'));
    xhr.onabort = () =>
      fail(new DOMException('Upload cancelled', 'AbortError'));
    if (signal) {
      if (signal.aborted) {
        fail(new DOMException('Upload cancelled', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
    }
    xhr.send(body);
  });
}

/** Multipart upload (real file bytes), with progress and cancel. */
async function upload<T>(
  path: string,
  form: FormData,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<T> {
  const auth = await authHeaders();
  // Service workers can intercept fetch uploads reliably, while Chromium can
  // leave an MSW-intercepted multipart XHR pending forever. Mock uploads are
  // tiny local fixtures, so report coarse progress and keep XHR for real bytes.
  if (USE_MSW) {
    onProgress?.(0);
    const res = await fetch(`${API_BASE}${path}`, {
      body: form,
      headers: auth,
      method: 'POST',
      signal,
    });
    if (!res.ok) throw await fetchError(res, auth);
    onProgress?.(100);
    if (res.status === 204) return undefined as T;
    const body = await res.text();
    return (body ? JSON.parse(body) : undefined) as T;
  }
  return sendWithProgress<T>(
    'POST',
    `${API_BASE}${path}`,
    auth,
    form,
    onProgress,
    signal
  );
}

/** A presigned bucket PUT: its link and the headers it signs. */
export interface BucketPut {
  headers: Record<string, string>;
  url: string;
}

/** A bucket's refusal of an upload's bytes: the bucket answers in its own
 * shape, so the refusal is named as an upload that did not finish. */
function bucketRefusal(status: number, statusText: string) {
  return new ApiError(status, statusText, undefined, {
    code: 'upload_incomplete',
  });
}

/** PUTs a file to a presigned bucket link (Epo 2026-12-02) with only the
 * headers the link signs: the session's auth headers never reach the bucket.
 * Under MSW it goes by fetch, as mock uploads do. */
export async function putToBucket(
  link: BucketPut,
  body: Blob,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<void> {
  if (USE_MSW) {
    onProgress?.(0);
    const res = await fetch(link.url, {
      body,
      headers: link.headers,
      method: 'PUT',
      signal,
    });
    if (!res.ok) throw bucketRefusal(res.status, res.statusText);
    onProgress?.(100);
    return;
  }
  try {
    await sendWithProgress<void>(
      'PUT',
      link.url,
      link.headers,
      body,
      onProgress,
      signal
    );
  } catch (error) {
    if (isApiError(error)) throw bucketRefusal(error.status, error.statusText);
    throw error;
  }
}

type RequestOptions = Pick<RequestInit, 'signal'>;

export const api = {
  del: <T>(path: string, options?: RequestOptions) =>
    request<T>(path, { ...options, method: 'DELETE' }),
  get: <T>(path: string, options?: RequestOptions) => request<T>(path, options),
  patch: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>(path, {
      ...options,
      body: body === undefined ? undefined : JSON.stringify(body),
      method: 'PATCH',
    }),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>(path, {
      ...options,
      body: body === undefined ? undefined : JSON.stringify(body),
      method: 'POST',
    }),
  /** A raw body sent as its own type, such as a recorded clip. */
  postBlob: <T>(path: string, body: Blob, options?: RequestOptions) =>
    request<T>(path, {
      ...options,
      body,
      headers: { 'Content-Type': body.type },
      method: 'POST',
    }),
  put: <T>(path: string, body?: unknown, options?: RequestOptions) =>
    request<T>(path, {
      ...options,
      body: body === undefined ? undefined : JSON.stringify(body),
      method: 'PUT',
    }),
  upload: <T>(
    path: string,
    form: FormData,
    onProgress?: (pct: number) => void,
    signal?: AbortSignal
  ) => upload<T>(path, form, onProgress, signal),
};

/** Central query-key registry for TanStack Query. */
export const qk = {
  /** Under conversations, so invalidating the list refreshes it too. */
  archivedConversations: (wsId: string | null) =>
    wsId
      ? (['workspace', wsId, 'conversations', 'archived'] as const)
      : (['account-chat', 'conversations', 'archived'] as const),
  /** One assignment, its report and an attempt. */
  assignment: (id: string) => ['assignment', id] as const,
  assignmentAttempt: (id: string) => ['assignment-attempt', id] as const,
  assignmentReport: (id: string) => ['assignment', id, 'report'] as const,
  /** A class's assignments; refreshed with the rest of study. */
  assignments: (wsId: string) =>
    ['workspace', wsId, 'study', 'assignments'] as const,
  attempt: (id: string) => ['attempt', id] as const,
  billing: ['billing'] as const,
  /** The Canvas page's panel: every canvas the caller has. */
  canvases: ['canvases'] as const,
  cards: (flashcardSetId: string) =>
    ['flashcardSet', flashcardSetId, 'cards'] as const,
  continue: (workspaceId?: string) =>
    ['review', 'history', 'continue', workspaceId ?? null] as const,
  continueRoot: ['review', 'history', 'continue'] as const,
  /** One conversation's row, read by id when its list page is not loaded. */
  conversation: (convId: string) => ['conversation', convId, 'row'] as const,
  /** One workspace's chats, or with null the account chat's. */
  conversations: (wsId: string | null) =>
    wsId
      ? (['workspace', wsId, 'conversations'] as const)
      : (['account-chat', 'conversations'] as const),
  deletionPreflight: ['account', 'deletion'] as const,
  /** Files › Canvas: the caller's marked drawings. */
  drawings: ['drawings'] as const,
  events: ['events'] as const,
  /** Explore's list: one kind, query, order and author. */
  explore: (params: ExploreParams) => ['explore', params] as const,
  /** Every Explore list, a public bank's More from included. */
  exploreAll: ['explore'] as const,
  extraction: (id: string) => ['extraction', id] as const,
  file: (id: string) => ['file', id] as const,
  fileLinks: (id: string, consumer: 'view' | 'preview' = 'view') =>
    ['file-links', id, consumer] as const,
  files: (wsId: string) => ['workspace', wsId, 'files'] as const,
  /** Under `files`, so a file list invalidation refetches it too. */
  filesRecent: (wsId: string) =>
    ['workspace', wsId, 'files', 'recent'] as const,
  flashcardSet: (id: string) => ['flashcardSet', id] as const,
  /** Learning → History: revisions and attempts; under review, so study
   * refreshes take it along. */
  history: (params?: unknown) => ['review', 'history', params ?? null] as const,
  historyRoot: ['review', 'history'] as const,
  ingestSlots: ['me', 'ingest-slots'] as const,
  integrations: ['integrations'] as const,
  invoices: ['billing', 'invoices'] as const,
  /** The Files page's list (files, submissions, blocks, embeds), under the
   * owned files' root so whatever refreshes the owned file lists refreshes it
   * too; a setQueriesData over that root skips it (patchFileInCache). */
  items: (params?: unknown) =>
    ['files', 'owned', 'items', params ?? null] as const,
  itemsRoot: ['files', 'owned', 'items'] as const,
  labels: ['labels'] as const,
  /** Learning's Overview. */
  learningOverview: ['review', 'learning'] as const,
  libraryFigure: (id: string) => ['library-figure', id] as const,
  material: (id: string) => ['material', id] as const,
  materialDiscussions: (id: string) => ['material', id, 'discussions'] as const,
  materials: (wsId: string) => ['workspace', wsId, 'materials'] as const,
  /** A connection's Recent activity. */
  mcpConnectionCalls: (id: string) => ['mcp-connections', id, 'calls'] as const,
  /** Settings → Connected apps: the outside agents connected to the account. */
  mcpConnections: ['mcp-connections'] as const,
  me: ['me'] as const,
  memberProfile: (wsId: string, memberId: string) =>
    ['workspace', wsId, 'study', 'members', memberId] as const,
  /** Study → Members and a member's profile; refreshed with the rest of
   * study. */
  membersProgress: (wsId: string) =>
    ['workspace', wsId, 'study', 'members'] as const,
  messages: (convId: string) => ['conversation', convId, 'messages'] as const,
  notificationPrefs: ['notification-prefs'] as const,
  notifications: ['notifications'] as const,
  notificationUnread: ['notifications', 'unread-count'] as const,
  ownedFiles: (params?: unknown) => ['files', 'owned', params ?? null] as const,
  ownedFilesRoot: ['files', 'owned'] as const,
  /** GET /materials: the blocks a member can open, as the workspace canvas
   * lists a workspace's quizzes and sets. */
  ownedMaterials: (params?: unknown) =>
    ['materials', 'owned', params ?? null] as const,
  ownedMaterialsRoot: ['materials', 'owned'] as const,
  /** The workspace's Practice page; refreshed with the rest of study. */
  practice: (wsId: string) => ['workspace', wsId, 'study', 'practice'] as const,
  quiz: (id: string) => ['quiz', id] as const,
  /** GET /recent: Recent Files. */
  recent: ['recent'] as const,
  reviewResult: (id: string) => ['review', 'result', id] as const,
  /** Everything under Learning, past reviews included. */
  reviewRoot: ['review'] as const,
  reviewSession: (id: string) => ['review', 'session', id] as const,
  search: (q: string) => ['search', q] as const,
  /** The film a deck's slide link plays. */
  slideFilm: (deckId: string, linkId: string) =>
    ['slide-film', deckId, linkId] as const,
  sourceUploadPolicy: (wsId?: string) =>
    ['source-upload-policy', wsId ?? null] as const,
  study: (wsId: string) => ['workspace', wsId, 'study'] as const,
  /** Study → Summary; refreshed with the rest of study. */
  studyTopics: (wsId: string) =>
    ['workspace', wsId, 'study', 'topics'] as const,
  /** A class's Submission files tab; refreshed with the rest of study. */
  submissionFiles: (wsId: string) =>
    ['workspace', wsId, 'study', 'submission-files'] as const,
  tags: (kind: string) => ['tags', kind] as const,
  tasks: ['tasks'] as const,
  /** GET /todo: the To do page, across the viewer's classes. */
  todo: ['todo'] as const,
  /** GET /todo/done: the To do page's Done tab, a page at a time. */
  todoDone: (params?: unknown) => ['todo', 'done', params ?? null] as const,
  topics: (wsId: string) => ['workspace', wsId, 'topics'] as const,
  trash: (wsId?: string) => ['trash', wsId ?? 'all'] as const,
  usage: ['usage'] as const,
  usageEvents: (params?: unknown) =>
    ['usage', 'events', params ?? null] as const,
  workspace: (id: string) => ['workspace', id] as const,
  workspaceCollaborators: (id: string) =>
    ['workspace', id, 'collaborators'] as const,
  /** The Dashboard's owner, members and Activity; under `files` like
   * Recent files, so a file list invalidation refetches it too. */
  workspaceDashboard: (wsId: string) =>
    ['workspace', wsId, 'files', 'dashboard'] as const,
  workspaceInvites: (id: string) => ['workspace', id, 'invites'] as const,
  workspaceMCPCallFilters: (id: string) =>
    ['workspace', id, 'mcp-call-filters'] as const,
  /** Workspace settings → Agent activity, the owner's log of MCP calls. */
  workspaceMCPCalls: (id: string, filters?: unknown) =>
    ['workspace', id, 'mcp-calls', filters ?? null] as const,
  workspaceMembers: (id: string) => ['workspace', id, 'members'] as const,
  workspaceReview: (wsId: string, params?: unknown) =>
    ['workspace', wsId, 'review', params ?? null] as const,
  workspaceStats: (id: string) => ['workspace', id, 'stats'] as const,
  workspaces: (params?: unknown) => ['workspaces', params ?? null] as const,
};
