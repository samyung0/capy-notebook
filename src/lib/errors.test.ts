import { describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '@/api/client';
import { m } from '@/i18n';
import {
  deferStorageRefusal,
  describeError,
  errorCopy,
  errorKind,
  handleWorkspaceRefusals,
  isAbortError,
  isChunkLoadError,
  isNonDisclosing,
  OfflineError,
  toastKeyFor,
  unexpectedErrorId,
} from './errors';

describe('frontend error normalization', () => {
  it.each([
    [new ApiError(401, 'Unauthorized'), 'auth'],
    [new ApiError(403, 'Forbidden'), 'forbidden'],
    [new ApiError(404, 'Not Found'), 'notFound'],
    [new ApiError(422, 'Unprocessable Entity'), 'validation'],
    [new ApiError(503, 'Service Unavailable'), 'server'],
    [new TypeError('Failed to fetch'), 'network'],
  ] as const)('classifies %s as %s', (error, kind) => {
    expect(errorKind(error)).toBe(kind);
  });

  it('names an upload whose bytes never reached the bucket', () => {
    const error = new ApiError(409, 'Conflict', undefined, {
      code: 'upload_incomplete',
    });
    expect(describeError(error)).toMatchObject({
      action: 'retry',
      title: m.error_upload_incomplete(),
    });
    expect(errorCopy(error, 'fallback')).toBe(m.error_upload_incomplete());
  });

  // A bank question's save or move with a film or picture over the caller's
  // limit (Epo 2026-12-23); an upload's refusal names none.
  it('names the file over the limit', () => {
    const refused = (name?: string) =>
      new ApiError(400, 'Bad Request', undefined, {
        code: 'file_too_large',
        maxBytes: 10 << 20,
        name,
      });
    expect(describeError(refused('wave.cmv'))).toEqual({
      description: m.error_named_file_too_large_body({
        mb: 10,
        name: 'wave.cmv',
      }),
      title: m.error_named_file_too_large_title(),
    });
    expect(describeError(refused()).title).not.toBe(
      m.error_named_file_too_large_title()
    );
  });

  // A bank copy with no question left to make (Epo 2026-12-23).
  it('names the question a refused copy would have emptied', () => {
    const film = {
      assetId: 'f_1',
      limitBytes: 10 << 20,
      number: 3,
      questionId: 'bq_1',
    };
    const error = new ApiError(422, 'Unprocessable Entity', undefined, {
      code: 'bank_questions_emptied',
      droppedAssets: [film],
    });
    expect(describeError(error)).toEqual({
      description: `Nothing was copied. ${m.bank_question_film_large({
        mb: 10,
        numbers: '3',
      })}`,
      title: m.error_questions_not_copied_title(),
    });
    expect(unexpectedErrorId(error)).toBeNull();
  });

  it.each([
    ['grading_limit', 429, m.error_grading_limit_title()],
    ['invite_recently_sent', 429, m.error_invite_recently_sent_title()],
    ['invite_limit', 429, m.error_invite_limit_title()],
    ['comment_limit', 409, m.error_comment_limit_title()],
    ['annotation_limit', 409, m.error_annotation_limit_title()],
    ['event_limit', 409, m.error_event_limit_title()],
    ['assignment_limit', 409, m.error_assignment_limit_title()],
    ['assignment_open_limit', 409, m.error_assignment_open_limit_title()],
    ['checkout_limit', 429, m.error_checkout_limit_title()],
    ['rate_limit_unavailable', 503, m.error_rate_limit_unavailable_title()],
    ['too_many_open_uploads', 429, m.error_too_many_open_uploads_title()],
  ] as const)('names the %s refusal', (code, status, title) => {
    const error = new ApiError(status, 'Refused', undefined, { code });
    expect(describeError(error).title).toBe(title);
    expect(unexpectedErrorId(error)).toBeNull();
  });

  // Epo 2026-12-12: a publish whose lost canvas picture could not be drawn
  // again is a toast with the generic words and no error id; Sentry holds
  // its trace.
  it('reads a lost canvas picture as a server failure with no error id', () => {
    const error = new ApiError(503, 'Service Unavailable', undefined, {
      code: 'canvas_picture_failed',
      traceId: 'trace-1',
    });
    expect(describeError(error).title).toBe(m.error_server_title());
    expect(unexpectedErrorId(error)).toBeNull();
  });

  // A publish or copy whose picture redraw finds collab busy reads collab's
  // busy words, no error id (Epo 2026-12-12).
  it('reads collab busy in its own words with no error id', () => {
    const error = new ApiError(503, 'Service Unavailable', undefined, {
      code: 'collaboration_busy',
      traceId: 'trace-1',
    });
    expect(describeError(error)).toEqual({
      description:
        'The server is busy; nothing was changed. Try again in a minute.',
      title: 'The server is busy; nothing was changed. Try again in a minute.',
    });
    expect(unexpectedErrorId(error)).toBeNull();
  });

  it('explains captured source changes as a manually retryable request', () => {
    const error = new ApiError(409, 'Conflict', undefined, {
      code: 'source_changed',
    });
    expect(errorKind(error)).toBe('sourceChanged');
    expect(describeError(error)).toEqual({
      action: 'retry',
      description: m.error_source_changed_body(),
      icon: 'fileError',
      title: m.error_source_changed_title(),
    });
  });

  it('reads any Huma error code and gives it its own copy', async () => {
    const reply = (code: string, status: number) =>
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            detail: 'raw server text',
            errors: [{ message: code }],
            status,
            title: 'Conflict',
          }),
          { status }
        )
      );
    vi.stubGlobal('fetch', reply('revision_conflict', 409));
    const stale = await api.patch('/materials/m/metadata', {}).catch((e) => e);
    vi.stubGlobal('fetch', reply('workspace_limit_exceeded', 403));
    const workspaces = await api.post('/workspaces', {}).catch((e) => e);
    vi.stubGlobal('fetch', reply('account_deletion_busy', 409));
    const busy = await api.post('/account/restore', {}).catch((e) => e);
    vi.stubGlobal('fetch', reply('checkout_starting', 409));
    const starting = await api.post('/billing/checkout', {}).catch((e) => e);
    vi.stubGlobal('fetch', reply('rate_limited', 429));
    const limited = await api.post('/files/trash', {}).catch((e) => e);
    vi.unstubAllGlobals();

    expect(stale).toMatchObject({ code: 'revision_conflict', status: 409 });
    expect(describeError(stale)).toEqual({
      action: 'reload',
      description: m.error_revision_conflict_body(),
      title: m.error_revision_conflict_title(),
    });
    expect(errorCopy(stale, 'fallback')).not.toContain('raw server text');
    expect(describeError(workspaces).title).toBe(
      m.error_workspace_limit_title()
    );
    // A conflict that is not a stale revision keeps its own copy.
    expect(describeError(busy).title).toBe(
      m.error_account_deletion_busy_title()
    );
    // A double Subscribe click is not told a subscription exists.
    expect(describeError(starting).title).toBe(
      m.error_checkout_starting_title()
    );
    // The per-user request limit says to wait, with no Retry.
    expect(describeError(limited)).toEqual({
      description: m.error_rate_limited_body(),
      title: m.error_rate_limited_title(),
    });
  });

  it('classifies coded quota failures independently of status', () => {
    // The charged account's own refusal carries its numbers.
    const error = new ApiError(403, 'Forbidden', undefined, {
      code: 'storage_quota_exceeded',
      ownerUserId: 'u_me',
    });

    expect(errorKind(error)).toBe('quota');
    expect(describeError(error).action).toBe('subscription');
  });

  it.each([
    ['item_bank_limit', m.error_item_bank_limit_body({ free: 5, pro: 50 })],
    [
      'bank_question_limit',
      m.error_bank_question_limit_body({ free: 100, pro: 2000 }),
    ],
  ])(
    'gives %s the Free and Pro caps and the subscription page',
    (code, body) => {
      expect(
        describeError(new ApiError(409, 'Conflict', undefined, { code }))
      ).toMatchObject({ action: 'subscription', description: body });
    }
  );

  it('classifies workspace file-cap failures distinctly from storage quota', () => {
    const error = new ApiError(403, 'Forbidden', undefined, {
      code: 'files_limit_exceeded',
      filesLimit: 100,
    });

    expect(errorKind(error)).toBe('files');
    expect(describeError(error).action).toBeUndefined();
    expect(describeError(error).title).not.toBe(
      describeError(
        new ApiError(403, 'Forbidden', undefined, {
          code: 'storage_quota_exceeded',
        })
      ).title
    );
  });

  it('classifies an unavailable LLM model distinctly from validation', () => {
    const error = new ApiError(422, 'Unprocessable Entity', undefined, {
      code: 'model_unavailable',
    });

    expect(errorKind(error)).toBe('model');
    expect(describeError(error).title).not.toBe(
      describeError(new ApiError(422, 'Unprocessable Entity')).title
    );
  });

  it('classifies exhausted AI credits distinctly from storage quota', () => {
    const error = new ApiError(403, 'Forbidden', undefined, {
      code: 'llm_credits_exhausted',
    });

    expect(errorKind(error)).toBe('credits');
    expect(describeError(error).title).not.toBe(
      describeError(
        new ApiError(403, 'Forbidden', undefined, {
          code: 'storage_quota_exceeded',
        })
      ).title
    );
    expect(isNonDisclosing(error)).toBe(false);
    expect(describeError(error).action).toBe('subscription');
  });

  it('classifies ingest lease exhaustion separately from credit and stream limits', () => {
    const error = new ApiError(429, 'Too Many Requests', undefined, {
      code: 'too_many_ingest_leases',
    });
    expect(errorKind(error)).toBe('ingest');
    expect(describeError(error).title).toBe(m.error_ingest_slots_title());
  });

  it('classifies a busy provider as a retryable, distinct condition', () => {
    const error = new ApiError(503, 'Service Unavailable', undefined, {
      code: 'provider_busy',
      retryAfterSeconds: 5,
    });
    expect(errorKind(error)).toBe('busy');
    expect(describeError(error)).toEqual({
      action: 'retry',
      description: m.error_provider_busy_body(),
      title: m.error_provider_busy_title(),
    });
  });

  it('does not treat programming TypeErrors as network failures', () => {
    const error = new TypeError(
      "Cannot read properties of undefined (reading 'aiChat')"
    );

    expect(errorKind(error)).toBe('unknown');
    expect(describeError(error).title).not.toBe(
      describeError(new TypeError('Failed to fetch')).title
    );
  });

  // Chromium's, then Firefox's (JSMSG_DYNAMIC_IMPORT_FAILED).
  it.each([
    'Failed to fetch dynamically imported module: /assets/page.js',
    'error loading dynamically imported module: /assets/page.js',
  ])('recognizes dynamic import failures: %s', (message) => {
    const error = new TypeError(message);

    expect(isChunkLoadError(error)).toBe(true);
    expect(errorKind(error)).toBe('chunkLoad');
    expect(describeError(error).action).toBe('reload');
  });

  // A production chunk with a stylesheet (the drawing board's) fails in Vite's
  // preload helper, before the import.
  it("recognizes a chunk's stylesheet that failed to preload", () => {
    const error = new Error(
      'Unable to preload CSS for /assets/DrawingBoardScreen-Bx1.css'
    );

    expect(errorKind(error)).toBe('chunkLoad');
    expect(describeError(error).action).toBe('reload');
  });

  it('describes code that failed to load offline as offline, not as an update', () => {
    const chunk = new TypeError(
      'Failed to fetch dynamically imported module: /assets/page.js'
    );
    vi.stubGlobal('navigator', { onLine: false });
    try {
      expect(errorKind(chunk)).toBe('offline');
    } finally {
      vi.unstubAllGlobals();
    }
    // Back online, a page's offline failure stays offline until its retry
    // replaces it.
    const offline = new OfflineError('Offline', { cause: chunk });
    expect(errorKind(offline)).toBe('offline');
    expect(describeError(offline).icon).toBe('wifiOff');
  });

  it('treats authorization and missing-resource failures as non-disclosing', () => {
    expect(isNonDisclosing(new ApiError(401, 'Unauthorized'))).toBe(true);
    expect(isNonDisclosing(new ApiError(403, 'Forbidden'))).toBe(true);
    expect(isNonDisclosing(new ApiError(404, 'Not Found'))).toBe(true);
    expect(isNonDisclosing(new ApiError(500, 'Server Error'))).toBe(false);
  });

  it('recognizes cancellation and gives equivalent errors the same toast key', () => {
    const cancellation = new DOMException('Cancelled', 'AbortError');

    expect(isAbortError(cancellation)).toBe(true);
    expect(errorKind(cancellation)).toBe('cancelled');
    expect(toastKeyFor(new TypeError('Failed to fetch'))).toBe(
      toastKeyFor(new Error('network error'))
    );
  });
});

describe('error ids', () => {
  const id = 'a'.repeat(32);
  it.each([
    [
      'a 500',
      new ApiError(500, 'Internal Server Error', undefined, null, id),
      id,
    ],
    [
      'an uncoded 503',
      new ApiError(503, 'Service Unavailable', undefined, null, id),
      id,
    ],
    [
      'an unknown status',
      new ApiError(418, "I'm a teapot", undefined, null, id),
      id,
    ],
    [
      'a 5xx whose errors[] carry one word',
      new ApiError(
        503,
        'Service Unavailable',
        undefined,
        { code: 'timeout' },
        id
      ),
      id,
    ],
    [
      'a typed 5xx',
      new ApiError(
        503,
        'Service Unavailable',
        undefined,
        { code: 'ai_unavailable' },
        id
      ),
      null,
    ],
    [
      'a typed refusal',
      new ApiError(409, 'Conflict', undefined, { code: 'too_many_topics' }, id),
      null,
    ],
    ['a 404', new ApiError(404, 'Not Found', undefined, null, id), null],
    ['an exception', new TypeError('x is undefined'), null],
  ])('%s shows %s', (_, error, shown) => {
    expect(unexpectedErrorId(error)).toBe(shown);
  });
});

describe('frozen and storage refusals inside a workspace', () => {
  const frozen = new ApiError(403, 'Forbidden', undefined, {
    code: 'account_over_quota',
  });

  it('go to the open workspace status, and keep the own-account copy elsewhere', () => {
    expect(deferStorageRefusal(frozen)).toBe(false);
    expect(describeError(frozen).title).toBe(m.account_banner_frozen_title());
    const status = vi.fn();
    const leave = handleWorkspaceRefusals(status);
    expect(deferStorageRefusal(new ApiError(500, 'Server Error'))).toBe(false);
    expect(deferStorageRefusal(frozen)).toBe(true);
    // The upload dialog seeing the refusal the mutation cache deferred: the
    // status shows once.
    expect(deferStorageRefusal(frozen)).toBe(true);
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith(frozen);
    leave();
    expect(deferStorageRefusal(frozen)).toBe(false);
  });

  it("send the viewer's own quota refusal to the status, and keep another payer's", () => {
    const status = vi.fn();
    // Another account pays for the item and is full: the code alone.
    const payerQuota = new ApiError(403, 'Forbidden', undefined, {
      code: 'storage_quota_exceeded',
    });
    // The charged account (the viewer) gets its numbers.
    const ownQuota = new ApiError(403, 'Forbidden', undefined, {
      code: 'storage_quota_exceeded',
      ownerUserId: 'u_me',
      storageLimitBytes: 100,
    });
    const leave = handleWorkspaceRefusals(status);
    expect(deferStorageRefusal(payerQuota)).toBe(false);
    expect(describeError(payerQuota).title).toBe(m.storage_payer_full_strip());
    expect(deferStorageRefusal(ownQuota)).toBe(true);
    leave();
    expect(status.mock.calls).toEqual([[ownQuota]]);
  });
});
