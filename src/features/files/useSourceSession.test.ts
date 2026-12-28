import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { qk } from '@/api/client';

// Capy's vitest has no DOM, so the hook runs under a minimal hooks runtime:
// state and refs by call order, an effect when its deps change, enough to
// watch what one open does and read the state after it.
const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let next = 0;
  return {
    begin() {
      next = 0;
    },
    cleanups: [] as (() => void)[],
    get: (at: number) => slots[at],
    reset() {
      slots.length = 0;
      next = 0;
    },
    set(at: number, value: unknown) {
      slots[at] = value;
    },
    slot<T>(initial: () => T): [number, T] {
      const at = next++;
      if (!(at in slots)) slots[at] = initial();
      return [at, slots[at] as T];
    },
  };
});
vi.mock('react', async (load) => ({
  ...(await load<typeof import('react')>()),
  useCallback: <T>(callback: T) => hooks.slot(() => callback)[1],
  // No provider: the header's presence slot is absent.
  useContext: () => null,
  useEffect: (effect: () => undefined | (() => void), deps?: unknown[]) => {
    const [at, last] = hooks.slot<unknown[] | null>(() => null);
    if (last && deps?.every((dep, i) => Object.is(dep, last[i]))) return;
    hooks.set(at, deps ?? []);
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
  useRef: <T>(current: T) => hooks.slot(() => ({ current }))[1],
  useState: <T>(initial: T) => {
    // React calls an initializer function once.
    const [at, value] = hooks.slot(() =>
      typeof initial === 'function' ? (initial as () => T)() : initial
    );
    const set = (update: T | ((previous: T) => T)) =>
      hooks.set(
        at,
        typeof update === 'function'
          ? (update as (previous: T) => T)(hooks.get(at) as T)
          : update
      );
    return [value, set];
  },
}));

const { createSourceProvider, recorder, sending, takeSourceOpen } = vi.hoisted(
  () => ({
    createSourceProvider: vi.fn(),
    recorder: {
      adopt: vi.fn(),
      connected: vi.fn(),
      covered: vi.fn(),
      discard: vi.fn(async () => {}),
      disconnected: vi.fn(),
      dispose: vi.fn(async () => {}),
      refuse: vi.fn(),
      sequence: 0,
      snapshot: vi.fn(async () => {}),
    },
    // The draft send of never-accepted stored steps: settled by `release`.
    sending: { done: false, kept: false, nows: 0, release: () => {} },
    takeSourceOpen: vi.fn(),
  })
);
const invalidateQueries = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries }),
}));
// A fresh room token's answer: not found by default.
const tokenPost = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', async (load) => {
  const client = await load<typeof import('@/api/client')>();
  return { ...client, api: { ...client.api, post: tokenPost } };
});
vi.mock('@/api/hooks', () => ({ useMe: () => ({ data: { id: 'u_1' } }) }));
vi.mock('./sourceOpen', () => ({ takeSourceOpen }));
vi.mock('./sourceProvider', async (load) => ({
  ...(await load<typeof import('./sourceProvider')>()),
  createSourceProvider,
}));
vi.mock('@/lib/editDrafts', async (load) => ({
  ...(await load<typeof import('@/lib/editDrafts')>()),
  draftSender: vi.fn(() => {
    const settled = new Promise<void>((resolve) => {
      sending.release = () => {
        sending.done = true;
        resolve();
      };
    });
    return {
      get done() {
        return sending.done;
      },
      get kept() {
        return sending.kept;
      },
      now() {
        sending.nows += 1;
      },
      settled,
      stop() {},
    };
  }),
  dropExpiredGroup: vi.fn(),
  dropLostDrafts: vi.fn(async () => undefined),
  openRecoveryGroup: vi.fn(async () => null),
  readDrafts: vi.fn(async () => []),
  recordDrafts: vi.fn(() => recorder),
}));

import * as Y from 'yjs';
import { ApiError } from '@/api/client';
import type { SourceCollaborationToken, SourceSession } from '@/api/types';
import {
  COLLABORATION_NOT_FOUND_REASON,
  COLLABORATION_OUTDATED_REASON,
} from '@/features/notes/collaborationEvents';
import {
  DRAFT_EXPIRY_MS,
  dropExpiredGroup,
  dropLostDrafts,
  type EditDraft,
  openRecoveryGroup,
  readDrafts,
  recordDrafts,
} from '@/lib/editDrafts';
import {
  OFFICE_EDITING_PAUSED_REASON,
  type SourceProviderConfig,
} from './sourceProvider';
import { useSourceSession } from './useSourceSession';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, reject, resolve };
}

const SESSION = {
  baseSourceSHA256: 'a'.repeat(64),
  epoch: 1,
  fileId: 'f_1',
  format: 'docx',
  room: 'source:f_1:epoch:1',
  sourceURL: 'https://bucket.test/base',
} as SourceSession;
const TOKEN = {
  epoch: 1,
  room: SESSION.room,
  token: 't',
  url: 'wss://collab.test',
} as SourceCollaborationToken;

/** The frame's readiness as an Office view passes it (none for text). */
let viewReady: boolean | undefined;

/** Renders the hook again and returns what it returns now. */
const render = () => {
  hooks.begin();
  return useSourceSession('f_1', true, undefined, viewReady);
};

/** Opens the file with its base still downloading; resolves to the room's
 * provider options once the provider exists. */
async function open(session: SourceSession = SESSION) {
  const base = deferred<Uint8Array<ArrayBuffer>>();
  base.promise.catch(() => {});
  takeSourceOpen.mockResolvedValue({
    base: base.promise,
    credentials: TOKEN,
    session,
  });
  render();
  await vi.waitFor(() => {
    if (!createSourceProvider.mock.calls.length) throw new Error('No room yet');
  });
  const [options] = createSourceProvider.mock.calls[0] as [
    SourceProviderConfig,
  ];
  return { base, options };
}

beforeEach(() => {
  hooks.reset();
  tokenPost.mockReset();
  tokenPost.mockRejectedValue(new ApiError(404, 'Not Found'));
  recorder.discard.mockClear();
  recorder.refuse.mockClear();
  recorder.snapshot.mockClear();
  recorder.sequence = 0;
  vi.mocked(dropLostDrafts).mockClear();
  sending.done = false;
  sending.kept = false;
  sending.nows = 0;
  viewReady = undefined;
  createSourceProvider.mockReset();
  createSourceProvider.mockReturnValue({
    connect: vi.fn(),
    destroy: vi.fn(),
    disconnect: vi.fn(),
    hasUnsyncedChanges: false,
    isAuthenticated: true,
    isSynced: true,
    sendStateless: vi.fn(),
  });
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  // Paraglide keeps the locale there once it sees a window.
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
});
afterEach(() => {
  for (const cleanup of hooks.cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an Office edit session opening while its base downloads', () => {
  it('creates the room before the base lands and shows the document once it does', async () => {
    const { base, options } = await open();
    options.onSynced?.({ state: true });
    expect(render()).toMatchObject({ synced: true });
    expect(render().bytes).toBeUndefined();
    base.resolve(new Uint8Array([7]));
    await vi.waitFor(() => expect(render().bytes).toEqual(new Uint8Array([7])));
  });

  it('shows the base that arrives after the room refused this build', async () => {
    const { base, options } = await open();
    options.onAuthenticationFailed?.({ reason: COLLABORATION_OUTDATED_REASON });
    expect(render()).toMatchObject({ banner: 'outdated', outdated: true });
    expect(render().bytes).toBeUndefined();
    base.resolve(new Uint8Array([8]));
    await vi.waitFor(() => expect(render().bytes).toEqual(new Uint8Array([8])));
  });

  it('leaves a reader refused on rejoining as it was', async () => {
    const { options } = await open({ ...SESSION, access: 'read' });
    options.onSynced?.({ state: true });
    options.onAuthenticationFailed?.({
      reason: COLLABORATION_NOT_FOUND_REASON,
    });
    expect(render()).toMatchObject({
      banner: null,
      outdated: false,
      unavailable: null,
    });
  });

  it('keeps an editor refused on rejoining read-only, on the page', async () => {
    const { options } = await open({ ...SESSION, access: 'write' });
    options.onSynced?.({ state: true });
    options.onAuthenticationFailed?.({
      reason: COLLABORATION_NOT_FOUND_REASON,
    });
    await vi.waitFor(() =>
      expect(render()).toMatchObject({
        banner: 'access-lost',
        outdated: true,
        unavailable: null,
      })
    );
  });

  // Review 2026-11-20 (3, 4): the room's own not found, and a fresh token
  // is granted or says the file was restored since (409): it is live, and
  // the session rejoins.
  it.each([
    ['answers that the file was restored since', false],
    ['is granted', true],
  ])('rejoins when a fresh token %s', async (_, granted) => {
    const { options } = await open({ ...SESSION, access: 'write' });
    options.onSynced?.({ state: true });
    if (granted) tokenPost.mockResolvedValue(TOKEN);
    else tokenPost.mockRejectedValue(new ApiError(409, 'Conflict'));
    options.onAuthenticationFailed?.({
      reason: COLLABORATION_NOT_FOUND_REASON,
    });
    const provider = createSourceProvider.mock.results[0].value;
    await vi.waitFor(() => expect(provider.disconnect).toHaveBeenCalled());
    expect(render()).toMatchObject({ banner: null, outdated: false });
  });

  // Review 2026-11-20 (4): a trash only queues the room's eviction, so a
  // save may land first and fail not found; a fresh token decides before
  // anything is discarded.
  const saveLost = (options: SourceProviderConfig) =>
    options.onStateless?.({
      payload: JSON.stringify({
        epoch: SESSION.epoch,
        fileId: SESSION.fileId,
        lostAccess: 'not_found',
        recoverable: false,
        type: 'source-checkpoint-failed',
      }),
    });

  it('keeps the edits under the deleted strip when a save fails not found on a deleted file', async () => {
    const { options } = await open({ ...SESSION, access: 'write' });
    options.onSynced?.({ state: true });
    tokenPost.mockRejectedValue(
      new ApiError(410, 'Gone', undefined, {
        code: 'item_deleted',
        kind: 'doc',
        name: 'Plan.docx',
      })
    );
    saveLost(options);
    await vi.waitFor(() =>
      expect(render()).toMatchObject({ banner: 'deleted', outdated: true })
    );
    expect(recorder.snapshot).toHaveBeenCalled();
    expect(recorder.discard).not.toHaveBeenCalled();
    expect(dropLostDrafts).not.toHaveBeenCalled();
  });

  it('rejoins when a save fails not found on a file that is live', async () => {
    const { options } = await open({ ...SESSION, access: 'write' });
    options.onSynced?.({ state: true });
    tokenPost.mockResolvedValue(TOKEN);
    saveLost(options);
    const provider = createSourceProvider.mock.results[0].value;
    await vi.waitFor(() => expect(provider.disconnect).toHaveBeenCalled());
    expect(recorder.discard).not.toHaveBeenCalled();
    expect(render().banner).toBeNull();
  });

  it('goes back to the last save, its drafts dropped, when a fresh token says not found too', async () => {
    const { options } = await open({ ...SESSION, access: 'write' });
    options.onSynced?.({ state: true });
    saveLost(options);
    await vi.waitFor(() => expect(dropLostDrafts).toHaveBeenCalled());
    expect(recorder.discard).toHaveBeenCalled();
  });

  // Epo 2026-11-05 (Q644): it may be gone, so the file's read says; told its
  // access changed (4403) too (Epo 2026-11-20, "the page should itself
  // refetch and show the 404 error"). Meanwhile it stays under the strip.
  it.each([false, true])(
    'asks for the read when refused (access change first: %s)',
    async (changed) => {
      const { options } = await open({ ...SESSION, access: 'write' });
      options.onSynced?.({ state: true });
      invalidateQueries.mockClear();
      if (changed)
        options.onClose?.({
          code: 4403,
          reason: 'collaboration access changed',
        });
      options.onAuthenticationFailed?.({
        reason: COLLABORATION_NOT_FOUND_REASON,
      });
      await vi.waitFor(() =>
        expect(invalidateQueries).toHaveBeenCalledWith({
          queryKey: qk.file(SESSION.fileId),
        })
      );
      expect(render()).toMatchObject({
        banner: 'access-lost',
        unavailable: null,
      });
    }
  );

  // Review 2026-11-20 (3): a trashed file's session read may answer 404
  // before its token's 410; a fresh token decides before anything goes.
  it('keeps the stored edits of an open refused 404 while a fresh token says deleted', async () => {
    takeSourceOpen.mockRejectedValue(new ApiError(404, 'Not Found'));
    tokenPost.mockRejectedValue(
      new ApiError(410, 'Gone', undefined, {
        code: 'item_deleted',
        kind: 'doc',
        name: 'Plan.docx',
      })
    );
    render();
    await vi.waitFor(() => expect(render().unavailable).toBe('notFound'));
    expect(tokenPost).toHaveBeenCalledWith(
      '/files/f_1/collaboration-token',
      {}
    );
    expect(dropLostDrafts).not.toHaveBeenCalled();
  });

  it('drops the stored edits of an open refused 404 once a fresh token says so too', async () => {
    takeSourceOpen.mockRejectedValue(new ApiError(404, 'Not Found'));
    tokenPost.mockRejectedValue(new ApiError(404, 'Not Found'));
    render();
    await vi.waitFor(() => expect(dropLostDrafts).toHaveBeenCalled());
    expect(render().unavailable).toBe('notFound');
  });

  it('ends the session with the file error when the base cannot be read', async () => {
    const { base } = await open();
    base.reject(new Error('HTTP 500'));
    await vi.waitFor(() => expect(render().status).toBe('error'));
    expect(render().bytes).toBeUndefined();
  });
});

// Q827 A: a tab with unsaved edits goes to recovery when its room refuses a
// save or an update for good or is reset, and says so when the file reached
// its size limit.
describe('an edit session with unsaved edits whose room gives them up', () => {
  const opened = async () => {
    const { options } = await open({ ...SESSION, access: 'write' });
    options.onSynced?.({ state: true });
    recorder.sequence = 1;
    return (event: object) =>
      options.onStateless?.({ payload: JSON.stringify(event) });
  };

  it('names the size limit when a save is refused for it', async () => {
    const send = await opened();
    send({
      checkpointIds: [],
      epoch: SESSION.epoch,
      fileId: SESSION.fileId,
      reason: 'source_state_bytes',
      recoverable: false,
      type: 'source-checkpoint-failed',
    });
    expect(render()).toMatchObject({
      banner: 'refused-size',
      status: 'recovery',
    });
    expect(recorder.refuse).toHaveBeenCalled();
  });

  it('goes to recovery when the room naming it is reset', async () => {
    const send = await opened();
    send({
      evictionId: 'e',
      room: SESSION.room,
      type: 'authorization-revoked',
    });
    expect(render()).toMatchObject({ banner: 'refused', status: 'recovery' });
    expect(recorder.refuse).toHaveBeenCalled();
  });

  // Q831 A: the reset after a save lost for a trashed file is that save's,
  // so the lost-access handling decides and the edits stay under the deleted
  // strip as before, never collapsed into a refused row.
  it('leaves the reset after a save lost for a trashed file to its own handling', async () => {
    const token = deferred<never>();
    tokenPost.mockReturnValue(token.promise);
    const send = await opened();
    send({
      checkpointIds: [],
      epoch: SESSION.epoch,
      fileId: SESSION.fileId,
      lostAccess: 'not_found',
      recoverable: false,
      type: 'source-checkpoint-failed',
    });
    send({
      evictionId: 'e',
      room: SESSION.room,
      type: 'authorization-revoked',
    });
    token.reject(
      new ApiError(410, 'Gone', undefined, {
        code: 'item_deleted',
        kind: 'doc',
        name: 'Plan.docx',
      })
    );
    await vi.waitFor(() =>
      expect(render()).toMatchObject({ banner: 'deleted', outdated: true })
    );
    expect(recorder.snapshot).toHaveBeenCalled();
    expect(recorder.refuse).not.toHaveBeenCalled();
  });
});

// The server counts a handoff's answer only from the channel it asked, once
// that channel sent every edit; and edits read as saved after the pause closed
// the room only when the room said so.
describe('a maintenance pause while an edit has no receipt', () => {
  const event = (type: string, rest: object = {}) => ({
    payload: JSON.stringify({ fileId: SESSION.fileId, type, ...rest }),
  });
  const PREPARE = event('source-handoff-prepare', {
    checkpoint: 0,
    epoch: SESSION.epoch,
    id: 'h',
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const editing = async ({ edits = 1, synced = true } = {}) => {
    const { options } = await open({ ...SESSION, access: 'write' });
    const provider = createSourceProvider.mock.results[0].value;
    provider.isSynced = synced;
    if (synced) options.onSynced?.({ state: true });
    recorder.sequence = edits;
    /** What the room was sent of `type`. */
    const sent = (type: string) =>
      provider.sendStateless.mock.calls.filter(([payload]: [string]) =>
        payload.includes(type)
      ).length;
    /** The count and the sync change, as `RoomProvider` reports them. */
    const now = (unsent: boolean, isSynced: boolean) => {
      const was = provider.isSynced;
      provider.hasUnsyncedChanges = unsent;
      provider.isSynced = isSynced;
      if (!unsent) options.onUnsyncedChanges?.({ number: 0 });
      if (was !== isSynced) options.onSynced?.({ state: isSynced });
    };
    return { now, options, provider, sent };
  };

  it('keeps an unsent edit for recovery when the pause closes the room first', async () => {
    const { now, options, provider, sent } = await editing();
    provider.hasUnsyncedChanges = true;
    options.onStateless?.(PREPARE);
    await settle();
    now(false, false);
    options.onClose?.({ code: 4408, reason: 'Source handoff timed out' });
    await settle();
    expect(sent('source-handoff-ready')).toBe(0);
    options.onStateless?.(event('source-editing-paused'));
    expect(render()).toMatchObject({ banner: 'changed', status: 'recovery' });
    expect(recorder.snapshot).toHaveBeenCalled();
  });

  it('answers once a first sync took the edits made before it', async () => {
    const early = await editing({ synced: false });
    early.options.onStateless?.(PREPARE);
    await settle();
    early.now(true, true);
    await settle();
    expect(early.sent('source-handoff-ready')).toBe(0);
    early.now(false, true);
    await settle();
    expect(early.sent('source-handoff-ready')).toBe(1);
  });

  it('answers at once while it opens with no edit', async () => {
    const { options, sent } = await editing({ edits: 0, synced: false });
    options.onStateless?.(PREPARE);
    await settle();
    expect(sent('source-handoff-ready')).toBe(1);
  });

  it('gives up when its room joins again, asking for no receipt until it synced', async () => {
    const { now, options, provider, sent } = await editing();
    provider.hasUnsyncedChanges = true;
    options.onStateless?.(PREPARE);
    await settle();
    now(true, false);
    provider.sendStateless.mockClear();
    // Its receipt never comes here.
    render()
      .save()
      .catch(() => {});
    await settle();
    expect(sent('checkpoint-request')).toBe(0);
    now(false, true);
    await settle();
    expect(sent('checkpoint-request')).toBe(1);
    expect(sent('source-handoff-ready')).toBe(0);
  });

  it('keeps an edit it answered for when the room closes without saying it saved', async () => {
    const { options, sent } = await editing();
    options.onStateless?.(PREPARE);
    await settle();
    expect(sent('source-handoff-ready')).toBe(1);
    options.onClose?.({ code: 4423, reason: OFFICE_EDITING_PAUSED_REASON });
    options.onAuthenticationFailed?.({ reason: OFFICE_EDITING_PAUSED_REASON });
    await settle();
    expect(render()).toMatchObject({ banner: 'changed', status: 'recovery' });
  });
});

// Late merge M5 (review r1 L6): an Office file's stored edits past the
// 7-day expiry open once over their own base under the expired banner, are
// dropped as they open, and no room joins.
describe('an edit session opening with expired stored drafts', () => {
  it('opens them once under the expired banner and drops them', async () => {
    const row: EditDraft = {
      base: SESSION.baseSourceSHA256,
      data: Y.encodeStateAsUpdate(new Y.Doc()),
      id: 'b:state',
      key: 'u_1:file:f_1',
      kind: 'state',
      lineage: `${SESSION.room}@${SESSION.baseSourceSHA256}`,
      savedAt: Date.now() - DRAFT_EXPIRY_MS - 1,
      seq: 1,
      session: 'b',
    };
    vi.mocked(readDrafts).mockResolvedValueOnce([row]);
    vi.mocked(openRecoveryGroup).mockResolvedValueOnce({
      base: new Uint8Array([1]),
      doc: new Y.Doc(),
    });
    takeSourceOpen.mockResolvedValue({
      base: new Promise(() => {}),
      credentials: TOKEN,
      session: SESSION,
    });
    render();
    await vi.waitFor(() => expect(render().banner).toBe('expired'));
    expect(render().status).toBe('recovery');
    expect(dropExpiredGroup).toHaveBeenCalledWith([row], expect.any(Function));
    expect(createSourceProvider).not.toHaveBeenCalled();
  });
});

// Epo 2026-10-23: an Office join ends when its frame reports ready; one past
// its 30 s errors, and gets its status back once the frame is ready with the
// room synced (review r3 M1).
describe("an Office view whose frame is ready after its join's 30 s", () => {
  it('errors at 30 s, then reads Saved once the frame is ready', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true });
    viewReady = false;
    const { options } = await open();
    options.onSynced?.({ state: true });
    expect(render().status).toBe('saved');
    vi.advanceTimersByTime(30_000);
    expect(render().status).toBe('error');
    viewReady = true;
    render();
    expect(render().status).toBe('saved');
  });
});

// Q319, Q326, Q327: on open an accepted session's rows apply here, a
// never-accepted one's go through the draft send while the room joins
// (view-only, saving); not settled 30 s on, the synced session takes them
// itself, edits on, and every JOIN waits for the send until it settles.
describe('an edit session opening with stored drafts', () => {
  it('applies accepted rows, sends the others while joining, and past 30 s takes them with every JOIN waiting', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true });
    const row = {
      base: SESSION.baseSourceSHA256,
      data: Y.encodeStateAsUpdate(new Y.Doc()),
      key: 'u_1:file:f_1',
      kind: 'update',
      lineage: `${SESSION.room}@${SESSION.baseSourceSHA256}`,
      savedAt: Date.now(),
      seq: 1,
    } as const;
    const accepted: EditDraft = {
      ...row,
      accepted: true,
      id: 'a:1',
      session: 'a',
    };
    const pending: EditDraft = {
      ...row,
      grants: ['t'],
      id: 'b:1',
      session: 'b',
    };
    vi.mocked(readDrafts).mockResolvedValueOnce([accepted, pending]);
    const { options } = await open();
    expect(recordDrafts).toHaveBeenLastCalledWith(
      expect.objectContaining({ adopted: [accepted] })
    );
    expect(render().draftsSending).toBe(true);
    options.onSynced?.({ state: true });
    expect(render().status).toBe('saving');
    expect(options.beforeJoin?.()).toBeUndefined();
    vi.advanceTimersByTime(30_000);
    expect(recorder.adopt).toHaveBeenCalledWith([pending]);
    // The hold is no editing incident (Q360).
    expect(recorder.disconnected).toHaveBeenLastCalledWith(true);
    expect(render()).toMatchObject({ draftsSending: false, status: 'saving' });
    // Its connect asks for a send at once (Q328, Q360).
    expect(options.beforeJoin?.()).toBeInstanceOf(Promise);
    expect(sending.nows).toBe(1);
    // An offline blip meanwhile shows offline, then saving again once back.
    const page = (type: string) =>
      vi
        .mocked(window.addEventListener)
        .mock.calls.filter(([name]) => name === type)
        .at(-1)?.[1] as () => void;
    page('offline')();
    expect(render().status).toBe('offline');
    page('online')();
    expect(render()).toMatchObject({ banner: null, status: 'saving' });
    sending.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(options.beforeJoin?.()).toBeUndefined();
  });

  // Q360: settled before the 30 s with a group the room did not take, the
  // session opens again, which shows the group copy-only.
  it('opens again when its send settles with a group kept, the steps never applied', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true });
    const pending: EditDraft = {
      base: SESSION.baseSourceSHA256,
      data: Y.encodeStateAsUpdate(new Y.Doc()),
      grants: ['t'],
      id: 'b:1',
      key: 'u_1:file:f_1',
      kind: 'update',
      lineage: `${SESSION.room}@${SESSION.baseSourceSHA256}`,
      savedAt: Date.now(),
      seq: 1,
      session: 'b',
    };
    vi.mocked(readDrafts).mockResolvedValueOnce([pending]);
    recorder.adopt.mockClear();
    takeSourceOpen.mockClear();
    const { options } = await open();
    options.onSynced?.({ state: true });
    sending.kept = true;
    sending.release();
    await vi.advanceTimersByTimeAsync(0);
    render();
    await vi.waitFor(() => expect(takeSourceOpen).toHaveBeenCalledTimes(2));
    expect(recorder.adopt).not.toHaveBeenCalled();
  });
});

// Q465 (Epo 2026-10-28): no in-app guard; the tab's own close or reload asks
// first only while this device's draft storage fails and the room has not
// acknowledged a local edit. Working storage with an unacknowledged edit, or
// failing storage with nothing unacknowledged, leaves the tab free. Fails if
// the prompt arms on unacknowledged edits alone.
describe("an edit session's leave prompt", () => {
  const armings = () =>
    vi
      .mocked(window.addEventListener)
      .mock.calls.filter(([type]) => String(type) === 'beforeunload').length;
  const opened = async () => {
    const { options } = await open();
    options.onSynced?.({ state: true });
    const [{ onStorage }] = vi.mocked(recordDrafts).mock.calls.at(-1)!;
    const edit = () => options.document.getMap('edit').set('k', Date.now());
    return { edit, onStorage: onStorage! };
  };

  it('stays off for an unacknowledged edit while storage works', async () => {
    const { edit, onStorage } = await opened();
    edit();
    render();
    expect(armings()).toBe(0);
    onStorage(false);
    render();
    expect(armings()).toBe(1);
  });

  it('stays off while storage fails with nothing unacknowledged', async () => {
    const { edit, onStorage } = await opened();
    onStorage(false);
    render();
    expect(armings()).toBe(0);
    edit();
    render();
    expect(armings()).toBe(1);
  });
});
