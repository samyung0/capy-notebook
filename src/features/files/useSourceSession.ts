import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import {
  api,
  deletedItemOf,
  isAccountForbiddenError,
  isApiError,
  qk,
} from '@/api/client';
import { useMe } from '@/api/hooks';
import type { SourceCollaborationToken, SourceSession } from '@/api/types';
import {
  isRecoveryBanner,
  recoveryBanner,
  type SaveBannerState,
} from '@/components/banners/SaveBanner';
import { userToast } from '@/components/ui/userToast';
import {
  discardDeleted,
  showDeletedDrafts,
} from '@/features/collaboration/lostEdits';
import type { HeldEdits } from '@/features/collaboration/roomProvider';
import { markItemWorking } from '@/features/collaboration/roomRefusals';
import { COLLABORATION_READ_ONLY_REASON } from '@/features/notes/collaborationEvents';
import type { NoteEditorSaveState } from '@/features/notes/editorMode';
import {
  type RoomRefusal,
  refusalDropsDrafts,
  refusalKeepsDrafts,
  roomReconnector,
  roomRefusal,
  sendCheckpointRequest,
  socketOpen,
} from '@/features/notes/roomConnection';
import {
  SaveDelayClock,
  SOURCE_SAVE_DELAY_MS,
} from '@/features/notes/saveDelay';
import { toastDraftsLost, toastSaveUndone } from '@/features/notes/saveFailure';
import { m } from '@/i18n';
import { markUpdateAvailable } from '@/lib/appRelease';
import { SOURCE_STATE_MAX_BYTES } from '@/lib/const';
import {
  applyDrafts,
  DRAFT_SEND_WAIT_MS,
  type DraftRecorder,
  type DraftSender,
  deleteDrafts,
  draftKey as documentDraftKey,
  draftGroups,
  draftSender,
  dropExpiredGroup,
  dropLostDrafts,
  type EditDraft,
  markDraftsReported,
  openRecoveryGroup,
  readDrafts,
  recordDrafts,
  reportRecoveryGroup,
  sameSourceLineage,
  sourceLineage,
  splitOpenDrafts,
} from '@/lib/editDrafts';
import { editIncidentReporter } from '@/lib/editIncidents';
import { CopyError, errorCopy } from '@/lib/errors';
import { officeMark } from '@/lib/officeMarks';
import { sawRoom } from '@/lib/undoPayloads';
import { PresenceContext } from './fileModeContext';
import { fileMoved } from './fileMoved';
import { createOfficeCursors } from './officeCursors';
import { takeSourceOpen } from './sourceOpen';
import {
  createSourceProvider,
  OFFICE_EDITING_PAUSED_REASON,
  SOURCE_PUBLISHING_REASON,
  type SourceProvider,
  sourceDocOptions,
} from './sourceProvider';
import { applySavedSource } from './sourceState';

export type SourceSaveState =
  | 'connecting'
  | 'reconnecting'
  | 'saving'
  | 'saved'
  | 'offline'
  /** A save failed and the server is retrying; edits stay in the editor. */
  | 'unsaved'
  | 'error'
  | 'recovery'
  /** Its room refused this editor: the page stays, read-only under a strip. */
  | 'access-lost';
export const SOURCE_IFRAME_ORIGIN = Symbol('source-iframe');
/** A `source-checkpoint-failed` for the file's size limit (Q827 A). */
const SOURCE_SIZE_REASON = 'source_state_bytes';
const RESTORE_ORIGIN = Symbol('restore');
const LINEAGE_EPOCH = /:epoch:(\d+)@/;

export function acknowledgeSourceCheckpoint(
  state: {
    pending: Map<string, number>;
    acknowledged: number;
    sequence: number;
  },
  checkpointIds: readonly string[]
): boolean {
  let matched = false;
  for (const id of checkpointIds) {
    const sequence = state.pending.get(id);
    if (sequence !== undefined) {
      matched = true;
      state.acknowledged = Math.max(state.acknowledged, sequence);
    }
  }
  // An earlier request this receipt covers (one lost on a reconnect, say) is
  // answered too.
  for (const [id, sequence] of state.pending)
    if (sequence <= state.acknowledged) state.pending.delete(id);
  return matched && state.acknowledged >= state.sequence;
}

/**
 * Whether a checkpoint receipt covers every local change. A replaced session
 * also counts the changes the server held when this client answered handoff
 * ready (`handedOff`); a draft is skipped only for a receipt, which is durable.
 */
export function sourceChangesCovered(
  state: { acknowledged: number; sequence: number },
  handedOff = -1
): boolean {
  return Math.max(state.acknowledged, handedOff) >= state.sequence;
}

/** The room's updates as they arrived (Q549). */
export function createRoomFrames() {
  const listeners = new Set<(update: Uint8Array) => void>();
  return {
    emit: (update: Uint8Array) => {
      for (const listener of listeners) listener(update);
    },
    subscribe: (listener: (update: Uint8Array) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
export type RoomFrames = ReturnType<typeof createRoomFrames>;

/**
 * Whether a refusal is the Office maintenance pause: the gateway's
 * `office_editing_paused` answer (token or session) or the collaboration
 * service's `office-editing-paused` authentication reason.
 */
/** A failure this session already reported (strip, status or toast). */
class SourceSessionError extends CopyError {}

/** Draft storage is best effort (private mode, a full disk): a failure reads
 * as nothing stored and never blocks editing. */
async function bestEffort<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    console.warn('Source draft storage failed:', error);
    return null;
  }
}

/** A fresh room token's answer for a file a refusal may mean is deleted:
 * the request's error (410 `item_deleted`, 404, 403, a 409 for one restored
 * since, offline), or null for a token. */
async function askSourceToken(fileId: string): Promise<unknown> {
  try {
    await api.post(`/files/${fileId}/collaboration-token`, {});
    return null;
  } catch (error) {
    return error;
  }
}

const isConflict = (value: unknown) =>
  isApiError(value) && value.status === 409;

export function sessionReported(value: unknown): boolean {
  return value instanceof SourceSessionError;
}

/** The header status of an open source editor (null outside Edit), in the
 * note editor's states. */
export function sourceHeaderStatus(
  status: SourceSaveState,
  { editing, busy }: { editing: boolean; busy: boolean }
): NoteEditorSaveState | null {
  if (!editing) return null;
  if (busy && (status === 'saved' || status === 'saving')) return 'syncing';
  switch (status) {
    case 'connecting':
    case 'reconnecting':
    case 'offline':
    case 'saved':
    case 'unsaved':
    case 'error':
      return status;
    case 'saving':
      return 'syncing';
    case 'recovery':
      return 'error';
    case 'access-lost':
      return null;
  }
}

/**
 * Whether an edit open stops at the file's size limit, before it joins the
 * room (review r3 S1): no growth budget left (Epo 2026-10-17; text too,
 * 2026-10-20) and no restored drafts still to send. Recovery drafts open
 * before this check, so they can be seen, copied out or discarded; a read
 * session (its payer's storage is full) opens with its own banner.
 */
export function opensAtSizeLimit(
  session: { access: string; growthBudgetBytes?: number },
  restoredDrafts: number
) {
  return (
    session.access === 'write' &&
    session.growthBudgetBytes === 0 &&
    restoredDrafts === 0
  );
}

/**
 * An edit open the session stopped at the size limit drops to view with a
 * notice, and the mode control stays disabled from then on so the file reads
 * as not editable (Epo 2026-10-20); `toView` leaves the session. Returns
 * whether the control is disabled for it.
 */
export function useSizeLimitView(
  atSizeLimit: boolean,
  editing: boolean,
  toView: () => void
) {
  const [limited, setLimited] = useState(false);
  const toViewRef = useRef(toView);
  toViewRef.current = toView;
  useEffect(() => {
    if (!editing || !atSizeLimit) return;
    setLimited(true);
    toViewRef.current();
    userToast({ title: m.files_size_limit(), variant: 'warning' });
  }, [editing, atSizeLimit]);
  return limited || atSizeLimit;
}

export function maintenancePaused(value: unknown): boolean {
  return (
    value === OFFICE_EDITING_PAUSED_REASON ||
    (isApiError(value) && value.code === 'office_editing_paused')
  );
}

/** `onReadOnly` runs when the room turns read-only (a storage or frozen
 * refusal) after the unsaved changes were discarded: the view leaves the
 * session and drops to view mode. `viewReady` is an Office view's frame
 * reporting its replica ready: its join ends there, not at the room's first
 * sync as a text view's does (Epo 2026-10-23). */
export function useSourceSession(
  fileId: string,
  enabled: boolean,
  onReadOnly?: () => void,
  viewReady?: boolean
) {
  const { data: me } = useMe({ errorBoundary: false });
  const readOnlyHandler = useRef(onReadOnly);
  readOnlyHandler.current = onReadOnly;
  const viewReadyRef = useRef(viewReady);
  viewReadyRef.current = viewReady;
  const viewJoined = useRef(() => {});
  useEffect(() => {
    if (viewReady) viewJoined.current();
  }, [viewReady]);
  // The room's other editors go to the header's avatar group (Epo
  // 2026-10-20).
  const presence = useContext(PresenceContext);
  const reportPresence = useRef(presence);
  reportPresence.current = presence;
  // Office co-editors' cursors, under the presence's names (Epo 2026-10-20).
  const [cursors] = useState(createOfficeCursors);
  // The room's updates as they arrived, for the Office editor's engine (Q549).
  const [frames] = useState(createRoomFrames);
  const actorId = me?.id;
  const [loaded, setLoaded] = useState<{
    session: SourceSession;
    doc: Y.Doc;
    bytes: Uint8Array;
  } | null>(null);
  const [status, setStatus] = useState<SourceSaveState>('connecting');
  // The room's answer waits on the user's open budget (Epo 2026-10-20):
  // loading, not offline, until it syncs.
  const [slowed, setSlowed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Saves failing or unconfirmed (`delayed`), the room unreachable
  // (`offline…`), or recovery (`refused`, `changed`: the session shows unsaved
  // content it cannot save read-only, for copying, until Discard).
  const [banner, setBanner] = useState<SaveBannerState | null>(null);
  // The room dropped a group of pieces as late: the `unsynced` strip's Retry
  // until a join carries the edits, or its Discard (`discardDraft`) drops
  // them (Epo 2026-11-23), under every strip but `delayed`.
  const [heldRetry, setHeldRetry] = useState<HeldEdits | null>(null);
  // Offline past the bound this device may hold: the editor stops taking
  // edits until the room is back.
  const [offlineLimit, setOfflineLimit] = useState(false);
  // The room refuses this build (Capy was updated): the session stopped, the
  // view stays read-only under the outdated strip and the unsaved changes
  // stay stored for the reloaded page.
  const [outdated, setOutdated] = useState(false);
  // The edit open stopped at the file's size limit (`opensAtSizeLimit`).
  const [atSizeLimit, setAtSizeLimit] = useState(false);
  // The file was trashed or deleted, or access to it lost, while editing.
  const [unavailable, setUnavailable] = useState<
    'notFound' | 'forbidden' | null
  >(null);
  const discardHandler = useRef<(() => Promise<void>) | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const discardDraft = useCallback(async () => {
    if (!discardHandler.current) return;
    setDiscarding(true);
    try {
      await discardHandler.current();
    } catch (value) {
      setError(errorCopy(value, m.error_file_body()));
    } finally {
      setDiscarding(false);
    }
  }, []);
  const [generation, setGeneration] = useState(0);
  const [dirty, setDirty] = useState(false);
  // This device's draft storage is failing (the recorder's report).
  const [storageFailing, setStorageFailing] = useState(false);
  const [bufferDirty, setBufferDirty] = useState(false);
  const bufferDirtyRef = useRef(false);
  const pendingInput = useCallback((pending: boolean) => {
    bufferDirtyRef.current = pending;
    setBufferDirty(pending);
  }, []);
  const [handoff, setHandoff] = useState(false);
  // A newer version was published while this editor stayed open, or the
  // maintenance pause closed it (paused: the banner says so). Paused with no
  // document means the pause refused the session before it opened.
  const [replaced, setReplaced] = useState(false);
  const [paused, setPaused] = useState(false);
  // The room turned read-only (a frozen account or an owner at its storage
  // limit): the unsaved changes are discarded and the view drops to view mode
  // under the read-only strip.
  const [readOnly, setReadOnly] = useState(false);
  // Stored steps of never-accepted sessions are in the draft send while the
  // room joins (Q319): view-only until it settles. Held: past
  // DRAFT_SEND_WAIT_MS the session took them itself and edits on, nothing
  // live until the room took them (Q327). Both read as saving.
  const [draftsSending, setDraftsSending] = useState(false);
  const [draftsHeld, setDraftsHeld] = useState(false);
  const qc = useQueryClient();
  useEffect(() => {
    if (!readOnly) return;
    // Capabilities and the storage status follow from the refreshed reads.
    void qc.invalidateQueries({ queryKey: qk.me });
    void qc.invalidateQueries({ queryKey: ['workspace'] });
  }, [readOnly, qc]);
  const flushHandler = useRef<((pause?: boolean) => Promise<void>) | null>(
    null
  );
  const [synced, setSynced] = useState(false);
  // The id the room stored for a DOCX editor's layout worker (Q219).
  const [workerClientId, setWorkerClientId] = useState<number>();
  const runtime = useRef<{
    provider: SourceProvider;
    checkpoint: (flush?: boolean) => void;
    sequence: number;
    acknowledged: number;
    pending: Map<string, number>;
    recovery: boolean;
    /** The room synced since it last connected: receipts may be asked. */
    synced: boolean;
  } | null>(null);
  const flushWaiters = useRef<
    { sequence: number; resolve: () => void; reject: (error: Error) => void }[]
  >([]);
  const save = useCallback(async (): Promise<void> => {
    await flushHandler.current?.();
    const active = runtime.current;
    if (!active || active.recovery)
      return Promise.reject(new SourceSessionError(m.source_edit_recovery()));
    if (active.acknowledged >= active.sequence && !bufferDirtyRef.current)
      return Promise.resolve();
    // Authenticated, not yet synced: the sync's own request answers it.
    if (!(active.synced || active.provider.isAuthenticated))
      return Promise.reject(new SourceSessionError(m.source_edit_offline()));
    return new Promise((resolve, reject) => {
      flushWaiters.current.push({ reject, resolve, sequence: active.sequence });
      active.checkpoint(true);
    });
  }, []);

  useEffect(() => {
    if (!enabled || !fileId || !actorId) return;
    const draftKey = documentDraftKey(actorId, 'file', fileId);
    // A stored group shown in recovery (Discard deletes it), or the live
    // session's recorder (Discard drops what it wrote).
    let recoveryDrafts: Pick<EditDraft, 'id' | 'key' | 'seq'>[] | null = null;
    let recorder: DraftRecorder | null = null;
    let cancelled = false;
    // The effect ended (unmount, another file or session generation).
    let disposed = false;
    const controller = new AbortController();
    let provider: SourceProvider | null = null;
    let doc: Y.Doc | null = null;
    // What its deleted strip shows, for the page's Discard (Q39).
    let shownDeleted: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let goOffline = () => {};
    // Back online while the steps are held: saving again (Q328, Q360).
    let backOnline = () => {};
    // The draft send of never-accepted stored steps, and whether the steps
    // are held here (every JOIN waits for the send, Q327).
    let sender: DraftSender | null = null;
    let heldSteps = false;
    let heldEpisode = false;
    // Takes the pending steps once DRAFT_SEND_WAIT_MS passed and the room
    // synced, whichever comes last; its timer clears on teardown.
    let hold = () => {};
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    // The join (Epo 2026-10-23): one 30 s watch from here over the session
    // request, the room's answer and an Office view's ready; a session that
    // has not joined by then errors as a first join does.
    let joined = false;
    // The join's 30 s ran out before it finished (its error shows).
    let timedOut = false;
    // Reconnecting kept failing: edit on this device until it is back.
    const stuck = () => {
      if (cancelled || runtime.current?.recovery || heldSteps) return;
      if (joined) goOffline();
      else {
        timedOut = true;
        setStatus('error');
      }
    };
    const reconnect = roomReconnector({
      // Source rooms take no memory admission, so are never refused busy.
      onBusy: stuck,
      onStuck: stuck,
      // A closed session never reconnects (replaced, paused, reset).
      provider: () =>
        cancelled || runtime.current?.recovery ? null : provider,
    });
    reconnect.started();
    // Joined with the room synced (an Office view once its frame is ready
    // too). A join that finishes past its 30 s gets its status back, as a
    // note's late sync does (review r3 M1): an Office view's ready comes
    // after the sync that set it.
    const join = () => {
      const live = runtime.current;
      if (!live?.synced) return;
      joined = true;
      reconnect.connected();
      if (!timedOut) return;
      timedOut = false;
      setStatus(
        live.sequence > 0 && !sourceChangesCovered(live) ? 'saving' : 'saved'
      );
    };
    viewJoined.current = join;
    const report = editIncidentReporter('source_file', fileId);
    // The unconfirmed-edit warning is reported once until saving works again.
    let unconfirmedReported = false;
    const delay = new SaveDelayClock(SOURCE_SAVE_DELAY_MS, () => {
      if (cancelled || runtime.current?.recovery) return;
      setBanner((current) => current ?? 'delayed');
      if (unconfirmedReported) return;
      unconfirmedReported = true;
      report('unconfirmed_edit', undefined, recorder?.unsavedBytes);
    });
    const offline = () => {
      delay.disconnected();
      goOffline();
    };
    const online = () => backOnline();
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    const rejectWaiters = (reason: Error) => {
      for (const waiter of flushWaiters.current.splice(0))
        waiter.reject(reason);
    };
    // `asked`: a fresh token already answered for this failure.
    const fail = (value: unknown, asked = false) => {
      if (cancelled) return;
      // Refused before the room opened: the view falls back to view mode.
      if (maintenancePaused(value) && !runtime.current) {
        setPaused(true);
        return;
      }
      // Deleted before its room opened (Q39): nothing of its unsent edits is
      // on screen, so it is unavailable for now, its edits kept for the next
      // page load's offer. The page's read says it was deleted.
      if (deletedItemOf(value)) {
        void qc.invalidateQueries({ queryKey: qk.file(fileId) });
        setUnavailable('notFound');
        return;
      }
      // A trashed file's session read may answer its 404 before the token
      // its 410: a fresh token decides before anything is dropped, and one
      // that answers keeps the edits under the open's error.
      if (isApiError(value) && value.status === 404 && !asked) {
        void askSourceToken(fileId).then((answer) =>
          fail(answer === null || isConflict(answer) ? undefined : answer, true)
        );
        return;
      }
      if (isApiError(value) && (value.status === 404 || value.status === 403)) {
        const gone = value.status === 404;
        // The user no longer has this file: its stored edits go too (not
        // for a 403 about the account itself: suspended, deletion pending).
        if (!isAccountForbiddenError(value))
          void bestEffort(() =>
            dropLostDrafts(draftKey, gone ? 'not_found' : 'forbidden', report)
          );
        setUnavailable(gone ? 'notFound' : 'forbidden');
        return;
      }
      const next = new SourceSessionError(
        maintenancePaused(value)
          ? m.source_edit_paused_error()
          : errorCopy(value, m.error_file_body())
      );
      setError(next.message);
      setStatus('error');
      rejectWaiters(next);
    };
    discardHandler.current = async () => {
      if (recoveryDrafts) await deleteDrafts(recoveryDrafts);
      else await recorder?.discard();
      if (!cancelled) {
        pendingInput(false);
        setGeneration((value) => value + 1);
      }
    };
    setStatus('connecting');
    // The last session's held edits went with it (a Discard, a new file).
    setHeldRetry(null);
    setDirty(false);
    setStorageFailing(false);
    setHandoff(false);
    setReplaced(false);
    setDraftsSending(false);
    setDraftsHeld(false);
    setPaused(false);
    setReadOnly(false);
    setUnavailable(null);
    setSynced(false);
    setError(null);
    setBanner(null);
    setOfflineLimit(false);
    setOutdated(false);
    setAtSizeLimit(false);
    setLoaded(null);
    void (async () => {
      // The route may have started the session, token and base already.
      const [open, storedDrafts] = await Promise.all([
        takeSourceOpen(fileId, 'edit', controller.signal),
        bestEffort(() => readDrafts(draftKey)),
      ]);
      if (cancelled) return;
      const { base, credentials, session } = open;
      if (
        session.epoch !== credentials.epoch ||
        session.room !== credentials.room
      ) {
        controller.abort();
        throw new SourceSessionError(m.source_edit_session_changed());
      }
      const docOptions = sourceDocOptions(session.format);
      const shared = new Y.Doc(docOptions);
      doc = shared;
      // A text session carries its state; an Office editor takes its document
      // from the room's sync (the stored state may be a change over the seed).
      if (session.format === 'text')
        applySavedSource(shared, session, RESTORE_ORIGIN);
      const lineage = sourceLineage(session);
      const {
        current: restoredDrafts,
        expired,
        recovery: found,
        refused,
      } = await draftGroups(
        storedDrafts ?? [],
        lineage,
        sameSourceLineage(session.format)
      );
      const draft = found[0];
      const opened = draft
        ? await openRecoveryGroup(found, report, docOptions)
        : null;
      if (cancelled) return;
      if (draft && opened && typeof opened === 'object') {
        // Recovery shows the edits over their own base, an expired group
        // once.
        controller.abort();
        if (expired) dropExpiredGroup(found, report);
        else reportRecoveryGroup(found, report, refused);
        recoveryDrafts = found;
        shared.destroy();
        const recovered = opened.doc;
        doc = recovered;
        // The lineage names the epoch and base the edits grew from.
        const epoch = LINEAGE_EPOCH.exec(draft.lineage)?.[1];
        if (epoch === undefined)
          throw new Error(`Draft lineage names no epoch: ${draft.lineage}`);
        setLoaded({
          bytes: opened.base,
          doc: recovered,
          session: {
            ...session,
            baseSourceSHA256: draft.base!,
            epoch: Number(epoch),
          },
        });
        setStatus('recovery');
        setDirty(true);
        setBanner(recoveryBanner({ expired, refused }));
        // No room joins: recovery is its answer.
        reconnect.dispose();
        return;
      }
      // A draft nothing can draw was dropped; one whose base could not be
      // read stays for the next open.
      if (opened === 'dropped') toastDraftsLost();
      recoveryDrafts = null;
      if (opensAtSizeLimit(session, restoredDrafts.length)) {
        controller.abort();
        shared.destroy();
        doc = null;
        reconnect.dispose();
        setAtSizeLimit(true);
        return;
      }
      // The room opens while the base downloads; the view gets the document
      // with its base (`show`), however the room answers first.
      let shown = false;
      const show = async () => {
        shown = true;
        let bytes: Uint8Array;
        try {
          bytes = await base;
        } catch {
          // A failed base ends the session (`baseRead`).
          return;
        }
        if (!disposed && shown) setLoaded({ bytes, doc: shared, session });
      };
      // Accepted sessions' rows apply here, in one update (a long session
      // leaves a row per edit); never-accepted ones with stored tokens go
      // through the draft send (Q326).
      const { apply, send: pendingDrafts } = splitOpenDrafts(restoredDrafts);
      applyDrafts(shared, apply, RESTORE_ORIGIN);
      if (apply.length) setDirty(true);
      let initialToken: SourceCollaborationToken | null = credentials;
      const pending = new Map<string, number>();
      const active = {
        acknowledged: -1,
        checkpoint: () => {},
        // Times the channel ended or began to join again: a handoff waits on
        // the channel it asked, and counts no later one's answer.
        disconnects: 0,
        // Sequence at which this client answered handoff ready: the server
        // held every update then, so the publication includes them. Only the
        // connection the server waits on counts, so a disconnect clears it.
        handedOff: -1,
        pending,
        provider: null as unknown as SourceProvider,
        recovery: false,
        // The recorder counts local edits (restored drafts are edit 1).
        get sequence() {
          return recorder?.sequence ?? 0;
        },
        synced: false,
      };
      const unsyncedWaiters: (() => void)[] = [];
      // Only a client that synced once has an editor to keep on screen.
      let everSynced = false;
      // The token request that failed, if one did (the provider only reports
      // its own text for it).
      let tokenError: unknown = null;
      // The last room token handed to the provider: stored drafts keep it
      // (Q288).
      let lastToken: string | undefined;
      // Set by reset() and refuse(): later typing changes nothing stored.
      let discarded = false;
      // While a save lost for a gone file asks what happened
      // (`lostAfterAsking`): the room's reset after it is that save's, and
      // the lost-access handling answers it (Q831 A).
      let losing = false;
      // Set by stale(): a late change (the frame's last input) is stored
      // and nothing more is sent.
      let refusedBuild = false;
      // The room is unreachable and this session keeps editing on the
      // device: the offline banner, until the room syncs again.
      let offlineMode = false;
      let storageOk = true;
      let overLimit = false;
      const offlineBanner = (): SaveBannerState =>
        overLimit
          ? 'offline-limit'
          : storageOk
            ? 'offline'
            : 'offline-unstored';
      const showOffline = () => {
        if (offlineMode)
          setBanner((current) =>
            isRecoveryBanner(current) ? current : offlineBanner()
          );
      };
      // Refused for good: deleted, or gone or no longer this user's.
      // `deleted`: also a service-only not found a fresh token said was.
      const refusedFor = (
        refusal: RoomRefusal,
        failedToken: unknown,
        deleted: boolean
      ) => {
        if (disposed) return;
        // Deleted (Q39): its unsent edits stay, written whole so they draw
        // alone, shown read-only under the deleted strip until its Discard
        // deletes the rows the document shows and loads the page again.
        if (deleted) {
          void recorder?.snapshot();
          if (doc) shownDeleted = showDeletedDrafts(draftKey, { doc });
          discardHandler.current = async () =>
            discardDeleted({ file: true, id: fileId, keys: [draftKey] });
        }
        // An account lock keeps them (refusalDropsDrafts), and so does the
        // service's reason alone, for the file's read or the next page load
        // to settle. Queued before the recorder's discard, the report counts
        // this session's rows.
        else if (refusalDropsDrafts(refusal, failedToken)) {
          void bestEffort(() =>
            dropLostDrafts(
              draftKey,
              refusal === 'notFound' ? 'not_found' : 'forbidden',
              report
            )
          );
          void recorder?.discard();
        } else if (refusalKeepsDrafts(refusal, failedToken))
          void recorder?.snapshot();
        // Gone or no longer theirs, an access change (4403) included: the
        // file's read says, and a refused one ends what shows, saying they
        // lost access when the file had worked on the page (Epo 2026-11-20,
        // narrowing Q644).
        void qc.invalidateQueries({ queryKey: qk.file(fileId) });
        // The page stays until then: a reader as it was, an editor
        // read-only under a strip saying so.
        if (session.access === 'write') {
          clearTimeout(timer);
          rejectWaiters(new SourceSessionError(m.editor_access_lost()));
          setDirty(false);
          setHandoff(false);
          setStatus('access-lost');
          setBanner(deleted ? 'deleted' : 'access-lost');
          setOutdated(true);
        }
      };
      // Refused for good: the session stops here.
      const end = () => {
        cancelled = true;
        provider?.disconnect();
        // Typing under the strip goes nowhere, so it never reads Saving.
        if (session.access === 'write') discarded = true;
      };
      // The collaboration service's own "not found" with no token answer
      // behind it is also what a deleted file says: a fresh token decides,
      // and one that is granted, or answers 409 (restored since), rejoins:
      // the file is live.
      const refusedAfterAsking = async (
        refusal: RoomRefusal,
        failedToken: unknown
      ) => {
        const asks =
          refusal !== 'deleted' && refusalKeepsDrafts(refusal, failedToken);
        const answer = asks ? await askSourceToken(fileId) : undefined;
        if (cancelled) return;
        if (asks && (answer === null || isConflict(answer))) {
          reconnect.refused();
          return;
        }
        end();
        refusedFor(
          refusal,
          failedToken,
          refusal === 'deleted' || !!deletedItemOf(answer)
        );
      };
      // A save the service could not find the file for: a trash only queues
      // the room's eviction, so a save may land first. A fresh token
      // decides: deleted keeps the edits under the deleted strip, live (a
      // token, 409) rejoins, gone (404) goes back to the last save with
      // every session's drafts dropped, and no answer keeps them for the
      // file's read.
      const lostAfterAsking = async () => {
        losing = true;
        const answer = await askSourceToken(fileId);
        losing = false;
        if (cancelled) return;
        if (answer === null || isConflict(answer)) reconnect.refused();
        else if (isApiError(answer) && answer.status === 404)
          reset('not_found');
        else {
          end();
          refusedFor(
            deletedItemOf(answer) ? 'deleted' : 'notFound',
            null,
            !!deletedItemOf(answer)
          );
        }
      };
      goOffline = () => {
        if (cancelled || active.recovery || !everSynced || offlineMode) return;
        offlineMode = true;
        setStatus('offline');
        recorder?.disconnected();
        showOffline();
      };
      backOnline = () => {
        if (cancelled || !heldSteps || !offlineMode) return;
        offlineMode = false;
        setBanner((current) => (isRecoveryBanner(current) ? current : null));
        setStatus('saving');
      };
      // Back to the last saved version with nothing unsaved worth keeping:
      // this session's drafts go. Lost access or a file gone (`lostAccess`)
      // drops every session's drafts of the file, other tabs' included; the
      // reopened session shows the missing or no-access panel. The service
      // recorded this session's edits; the other sessions' drafts deleted
      // after it are reported here.
      const reset = (lostAccess?: 'forbidden' | 'not_found') => {
        if (cancelled) return;
        if (!sourceChangesCovered(active) || bufferDirtyRef.current)
          toastSaveUndone();
        cancelled = true;
        discarded = true;
        clearTimeout(timer);
        provider?.disconnect();
        rejectWaiters(new SourceSessionError(m.editor_save_failed_undone()));
        void (async () => {
          await recorder?.discard();
          // Rows of this lineage reached this room (another tab's too) and
          // are in the service's row; only other lineages are counted. A
          // same-lineage tab that was offline at the refusal (its edits never
          // reached the room) goes uncounted: an accepted undercount.
          const same = sameSourceLineage(session.format);
          if (lostAccess)
            await bestEffort(() =>
              dropLostDrafts(
                draftKey,
                lostAccess,
                report,
                (row) => !same(row.lineage, lineage)
              )
            );
          pendingInput(false);
          setGeneration((value) => value + 1);
        })();
      };
      // A save the server refused for good: the room went back to the last
      // good save. Unsaved edits stay in this session's drafts, marked
      // refused so no later open merges them back (they would replay the
      // refused state), and the editor shows them read-only for copying until
      // Discard (discardDraft) reopens the last good save. `sizeLimit`: the
      // file reached its size limit, which the banner says (Q827 A).
      const refuse = (sizeLimit = false) => {
        if (cancelled || active.recovery) return;
        if (sourceChangesCovered(active) && !bufferDirtyRef.current) {
          reset();
          return;
        }
        discarded = true;
        clearTimeout(timer);
        // One refused row of the whole state replaces this session's rows;
        // Discard deletes it.
        const refused = recorder?.refuse();
        recoveryDrafts = refused ? [refused] : [];
        rejectWaiters(new SourceSessionError(m.source_edit_recovery()));
        active.recovery = true;
        void show();
        setStatus('recovery');
        setBanner(sizeLimit ? 'refused-size' : 'refused');
        setSynced(false);
        provider?.disconnect();
      };
      // Capy was updated and the room refuses this build: the session stops
      // for the page load, read-only (a session that never synced shows its
      // base and this device's drafts), and its drafts stay for the reloaded
      // page, which sends them through the new version's checks.
      const stale = () => {
        if (cancelled) return;
        cancelled = true;
        refusedBuild = true;
        clearTimeout(timer);
        provider?.disconnect();
        markUpdateAvailable();
        rejectWaiters(new SourceSessionError(m.editor_outdated()));
        // Stored on this device for the reloaded page: leaving loses nothing,
        // so Reload asks nothing.
        if (storageOk) setDirty(false);
        void show();
        setHandoff(false);
        setStatus('error');
        setBanner(storageOk ? 'outdated' : 'outdated-unstored');
        setOutdated(true);
      };
      // Nothing local is pending any more: the receipt deletes the drafts.
      const settle = () => {
        setDirty(false);
        setError(null);
        void recorder?.covered(active.acknowledged);
      };
      const markSaved = () => {
        setStatus('saved');
        setBanner(null);
        unconfirmedReported = false;
        settle();
      };
      // A newer version was published, or the maintenance pause closed the
      // room. A saved client keeps its view read-only under the reload
      // banner; unsaved changes go to recovery. A storage or frozen refusal
      // (readOnly) discards the unsaved changes and their drafts instead, and
      // the view drops to view mode (onReadOnly). Only this client sees a
      // (re)connect refused read-only (`refusedConnect`): it reports what it
      // discards; the service records the refusals it sends itself.
      const replace = (
        reason: 'paused' | 'readOnly' | 'replaced' = 'replaced',
        refusedConnect = false
      ) => {
        if (reason === 'readOnly') {
          if (refusedConnect && (recorder?.unsaved || bufferDirtyRef.current))
            report('discard_unsaved', 'read_only', recorder?.unsavedBytes);
          // Discarded, not saved: the status never reads Saved.
          cancelled = true;
          active.acknowledged = active.sequence;
          pendingInput(false);
          setDirty(false);
          setError(null);
          void recorder?.discard();
          setBanner(null);
          shown = false;
          setLoaded(null);
          setHandoff(false);
          setReadOnly(true);
          readOnlyHandler.current?.();
        } else if (
          sourceChangesCovered(active, active.handedOff) &&
          !bufferDirtyRef.current
        ) {
          cancelled = true;
          active.acknowledged = active.sequence;
          markSaved();
          setHandoff(false);
          setPaused(reason === 'paused');
          setReplaced(true);
        } else {
          // The file moved on while edits waited: they open read-only, and
          // this session's rows stay until Discard drops them, with the
          // whole document a later open draws them over.
          active.recovery = true;
          void recorder?.snapshot();
          report(
            'other_epoch_draft',
            reason === 'paused' ? 'paused' : 'epoch_changed',
            recorder?.unsavedBytes
          );
          // Reported: a later open shows this lineage's rows (adopted ones
          // included) without a `reopen`. Read after the snapshot.
          const same = sameSourceLineage(session.format);
          void bestEffort(async () =>
            markDraftsReported(
              draftKey,
              (await readDrafts(draftKey))
                .filter((row) => same(row.lineage, lineage))
                .map((row) => row.id)
            )
          );
          void show();
          setStatus('recovery');
          setBanner('changed');
          setSynced(false);
        }
        provider?.disconnect();
      };
      // An explicit save (flush) persists at once; the idle request is
      // acknowledged by the room's next debounced store.
      // Only once synced (sendCheckpointRequest says why); an edit made
      // before then is covered by the request the sync sends.
      const checkpoint = (flush = false) => {
        if (!provider || active.recovery) return;
        const room = provider;
        const id = crypto.randomUUID();
        if (
          !sendCheckpointRequest(
            {
              // Not while it joins again: the edits go first, then the sync's
              // own request answers for this one, timed from here.
              send: (payload) => {
                if (room.isSynced) room.sendStateless(payload);
              },
              synced: active.synced,
            },
            { flush, id }
          )
        )
          return;
        clearTimeout(timer);
        pending.set(id, active.sequence);
        delay.requested(id);
      };
      active.checkpoint = checkpoint;
      provider = createSourceProvider({
        // A publication's first refusal never gets here (sourceProvider.ts).
        // While its never-accepted steps are held, a JOIN waits for the
        // draft send to take them (Q327), and a reconnect sends at once
        // (Q328, Q360).
        beforeJoin: () => {
          if (!heldSteps) return;
          sender?.now();
          return sender?.settled;
        },
        document: shared,
        name: session.room,
        onAuthenticationFailed: ({ reason }) => {
          if (cancelled || active.recovery) return;
          // Paused before this client saw the room's paused message.
          if (maintenancePaused(reason)) {
            replace('paused');
            return;
          }
          if (reason === SOURCE_PUBLISHING_REASON) {
            fail(new SourceSessionError(m.source_edit_publishing()));
            return;
          }
          const failedToken = tokenError;
          const refusal = roomRefusal(reason, failedToken);
          tokenError = null;
          if (refusal === 'readOnly') replace('readOnly', true);
          // Source rooms are never collected in place, so never late, nor
          // refused busy (no memory admission).
          else if (
            refusal === 'retry' ||
            refusal === 'late' ||
            refusal === 'busy'
          )
            reconnect.refused();
          // The room holds this document's client id for no one: not retried.
          else if (refusal === 'unassigned') refuse();
          else if (refusal === 'outdated') stale();
          else void refusedAfterAsking(refusal, failedToken);
        },
        onClose: () => {
          active.synced = false;
          active.disconnects++;
          // The room says so before it closes when what it held was saved.
          active.handedOff = -1;
          if (!cancelled) setSlowed(false);
          reconnect.closed(socketOpen(provider));
        },
        onDisconnect: () => {
          active.synced = false;
          delay.disconnected();
          active.disconnects++;
          active.handedOff = -1;
          reconnect.disconnected();
          if (!cancelled) setHandoff(false);
          if (!cancelled && !active.recovery) {
            setSynced(false);
            if (!navigator.onLine) {
              if (everSynced) goOffline();
              else setStatus('offline');
            } else if (!offlineMode)
              setStatus(everSynced ? 'reconnecting' : 'connecting');
          }
        },
        onFrame: frames.emit,
        // A session that ends held clears its strip as it goes.
        onHeld: (held) => {
          if (!(held && cancelled)) setHeldRetry(held);
        },
        onPresence: (connections) => {
          if (cancelled) return;
          reportPresence.current?.(connections);
          cursors.names(connections);
        },
        // Joined, the answer waiting on the open budget: reachable, so never
        // offline meanwhile (an offline episode before it ends here).
        onSlowed: (slowed) => {
          if (cancelled || active.recovery) return;
          if (!slowed) {
            setSlowed(false);
            return;
          }
          reconnect.slowed();
          setSlowed(true);
          if (!offlineMode) return;
          offlineMode = false;
          recorder?.connected();
          setBanner((current) => (isRecoveryBanner(current) ? current : null));
          setStatus(everSynced ? 'reconnecting' : 'connecting');
        },
        onStateless: ({ payload }) => {
          let event: {
            type?: string;
            fileId?: string;
            epoch?: number;
            newEpoch?: number;
            id?: string;
            checkpoint?: number;
            checkpointIds?: string[];
            message?: string;
            recoverable?: boolean;
            lostAccess?: 'forbidden' | 'not_found';
            reason?: string;
            room?: string;
            workspaceId?: string;
            evictionId?: string;
            mode?: string;
          };
          try {
            event = JSON.parse(payload);
          } catch {
            return;
          }
          if (cancelled) return;
          // The collaboration server names the room, not the file.
          if (event.type === 'room-read-only') {
            if (event.room === session.room) replace('readOnly');
            return;
          }
          // The room was reset (a save refused for good, a server error):
          // unsaved edits go to recovery, as after a refused save (Q827 A),
          // unless the save was lost for a gone file, whose own handling
          // decides (Q831 A).
          if (event.type === 'authorization-revoked') {
            if (event.room === session.room && !losing) refuse();
            return;
          }
          if (event.fileId !== fileId) return;
          // A Move, right before the room drains (Q454): the close that
          // follows reconnects as any drain does.
          if (event.type === 'file-moved') {
            if (event.workspaceId)
              void fileMoved(qc, fileId, event.workspaceId, event.evictionId);
            return;
          }
          if (event.type === 'source-handoff-cancel') {
            active.handedOff = -1;
            setHandoff(false);
            return;
          }
          if (
            event.type === 'source-handoff-prepare' &&
            event.epoch === session.epoch &&
            event.id
          ) {
            setHandoff(true);
            const handoffEvent = event;
            // Ready once the server holds every update: pending input is in
            // the document, the provider has nothing unsent, and edits made
            // before its first sync went with it. A channel that ended or
            // joins again counts nothing unsent while its edits wait for the
            // next sync: it is not ready. No save wait.
            const prepare = async () => {
              const disconnects = active.disconnects;
              try {
                await flushHandler.current?.(true);
                while (
                  provider &&
                  disconnects === active.disconnects &&
                  (provider.hasUnsyncedChanges ||
                    (active.sequence > 0 && !provider.isSynced))
                )
                  await new Promise<void>((resolve) =>
                    unsyncedWaiters.push(resolve)
                  );
                if (
                  cancelled ||
                  active.recovery ||
                  bufferDirtyRef.current ||
                  disconnects !== active.disconnects
                )
                  return;
                active.handedOff = active.sequence;
                provider?.sendStateless(
                  JSON.stringify({
                    checkpoint: handoffEvent.checkpoint,
                    clean: true,
                    epoch: session.epoch,
                    id: handoffEvent.id,
                    type: 'source-handoff-ready',
                  })
                );
              } catch (error) {
                fail(error);
              }
            };
            void prepare();
            return;
          }
          if (event.type === 'source-epoch-changed') {
            replace();
            return;
          }
          if (event.type === 'source-editing-paused') {
            replace('paused');
            return;
          }
          if (
            event.type === 'source-checkpoint-failed' &&
            event.epoch === session.epoch
          ) {
            if (event.recoverable === false) {
              if (event.lostAccess === 'not_found') void lostAfterAsking();
              else if (event.lostAccess) reset(event.lostAccess);
              else refuse(event.reason === SOURCE_SIZE_REASON);
              return;
            }
            // A slow failure: the server retries this save with backoff and
            // its receipt answers the same checkpoint ids, so they stay
            // pending and the drafts stay.
            setStatus('unsaved');
            rejectWaiters(new SourceSessionError(m.editor_save_delayed()));
            if (!sourceChangesCovered(active))
              setBanner((current) => current ?? 'delayed');
            return;
          }
          if (
            event.type !== 'checkpoint-persisted' ||
            event.epoch !== session.epoch ||
            !Array.isArray(event.checkpointIds)
          )
            return;
          const before = active.acknowledged;
          if (acknowledgeSourceCheckpoint(active, event.checkpointIds))
            markSaved();
          // Saving works again: the banner goes, and comes back only if the
          // oldest request still unanswered crosses the threshold.
          else if (active.acknowledged > before) {
            setBanner((current) => (current === 'delayed' ? null : current));
            unconfirmedReported = false;
          }
          delay.retain(pending.keys());
          flushWaiters.current = flushWaiters.current.filter((waiter) => {
            if (waiter.sequence <= active.acknowledged) {
              waiter.resolve();
              return false;
            }
            return true;
          });
        },
        onSynced: ({ state }) => {
          if (!state) active.disconnects++;
          if (state && !cancelled && !active.recovery) {
            active.synced = true;
            for (const resolve of unsyncedWaiters.splice(0)) resolve();
            setSlowed(false);
            if (joined || viewReadyRef.current !== false) join();
            delay.connected();
            if (offlineMode || heldEpisode) {
              offlineMode = false;
              heldEpisode = false;
              recorder?.connected();
              setBanner((current) =>
                isRecoveryBanner(current) ? current : null
              );
            }
            // Connecting ends at the first sync: Saved, or Saving while local
            // edits (restored drafts are edit 1) wait for the room's receipt.
            setStatus(everSynced || active.sequence > 0 ? 'saving' : 'saved');
            if (!everSynced) officeMark('synced');
            everSynced = true;
            // The page says so if it later loses the file.
            markItemWorking(true, fileId);
            void show();
            setWorkerClientId(provider?.workerClientId);
            setSynced(true);
            checkpoint(true);
            // A first sync after DRAFT_SEND_WAIT_MS still takes the held
            // steps (Q360).
            queueMicrotask(() => hold());
          }
        },
        onUnsyncedChanges: ({ number }) => {
          if (!number)
            for (const resolve of unsyncedWaiters.splice(0)) resolve();
        },
        token: async (previousToken) => {
          let token: SourceCollaborationToken;
          try {
            token =
              initialToken ??
              (await api.post<SourceCollaborationToken>(
                `/files/${fileId}/collaboration-token`,
                previousToken ? { previousToken } : {}
              ));
          } catch (error) {
            tokenError = error;
            // A reconnect during the maintenance pause.
            if (!cancelled && maintenancePaused(error)) replace('paused');
            throw error;
          }
          if (cancelled)
            throw new SourceSessionError(m.source_edit_session_changed());
          initialToken = null;
          sawRoom(token.room);
          if (token.epoch !== session.epoch || token.room !== session.room) {
            replace();
            throw new SourceSessionError(m.source_edit_session_changed());
          }
          // A reconnect after the account froze gets a read token.
          if (token.access === 'read') {
            replace('readOnly', true);
            throw new Error(COLLABORATION_READ_ONLY_REASON);
          }
          lastToken = token.token;
          return token.token;
        },
        // Stored drafts not yet covered by a receipt (Q236).
        unsent: () => !!recorder?.unsaved,
        url: credentials.url,
      });
      officeMark('provider');
      active.provider = provider;
      runtime.current = active;
      cursors.attach(provider.awareness);
      // A base that cannot be read ends the session as its read did before.
      const baseRead = async () => {
        try {
          await base;
        } catch (value) {
          if (controller.signal.aborted) return;
          fail(value);
          cancelled = true;
          provider?.disconnect();
        }
      };
      void baseRead();
      // Unsaved work is written as it happens (each local update, the whole
      // state once per offline episode and at unmount) and deleted by the
      // receipts that cover it. Storage that fails never blocks editing;
      // offline, the banner says the device holds nothing.
      recorder = recordDrafts({
        adopted: apply,
        base: { bytes: base, sha: session.baseSourceSHA256 },
        doc: shared,
        ignore: (origin) => origin === provider || origin === RESTORE_ORIGIN,
        key: draftKey,
        limitBytes: SOURCE_STATE_MAX_BYTES,
        limitsState: true,
        lineage,
        onLimit: (over) => {
          overLimit = over;
          if (!cancelled) setOfflineLimit(over);
          showOffline();
        },
        onLost: toastDraftsLost,
        onStorage: (ok) => {
          storageOk = ok;
          if (!disposed) setStorageFailing(!ok);
          showOffline();
        },
        report,
        token: () => lastToken,
      });
      // The draft send runs while the room joins (Q319, Q328); not settled
      // in time with the room synced, the session takes the steps itself
      // and edits on, nothing live until the send settles (Q327).
      if (pendingDrafts.length) {
        const current = draftSender(draftKey, () =>
          api.post<SourceCollaborationToken>(
            `/files/${fileId}/collaboration-token`,
            {}
          )
        );
        sender = current;
        setDraftsSending(true);
        let waitOver = false;
        hold = () => {
          if (!(waitOver && everSynced) || current.done || heldSteps) return;
          if (cancelled || sender !== current || active.recovery) return;
          heldSteps = true;
          heldEpisode = true;
          provider?.disconnect();
          recorder?.disconnected(true);
          applyDrafts(shared, pendingDrafts, RESTORE_ORIGIN);
          recorder?.adopt(pendingDrafts);
          setDirty(true);
          setDraftsSending(false);
          setDraftsHeld(true);
          provider?.connect();
        };
        holdTimer = setTimeout(() => {
          waitOver = true;
          hold();
        }, DRAFT_SEND_WAIT_MS);
        void current.settled.then(() => {
          clearTimeout(holdTimer);
          if (cancelled || sender !== current) return;
          const held = heldSteps;
          sender = null;
          heldSteps = false;
          setDraftsSending(false);
          setDraftsHeld(false);
          // A group the room did not take, its steps not applied here: the
          // reopen shows it copy-only (Q360). Held ones the JOIN's refusal
          // takes.
          if (current.kept && !held) setGeneration((value) => value + 1);
        });
      }
      shared.on('update', (_update: Uint8Array, origin: unknown) => {
        if (origin === provider || origin === RESTORE_ORIGIN || discarded)
          return;
        if (refusedBuild) {
          if (!storageOk) setDirty(true);
          return;
        }
        setDirty(true);
        setStatus(
          active.recovery ? 'recovery' : offlineMode ? 'offline' : 'saving'
        );
        clearTimeout(timer);
        timer = setTimeout(() => checkpoint(), 1000);
      });
    })().catch((value) => {
      // An open that ended before its room: no join to watch.
      if (!provider) reconnect.dispose();
      fail(value);
    });
    return () => {
      cancelled = true;
      disposed = true;
      shownDeleted?.();
      sender?.stop();
      clearTimeout(holdTimer);
      controller.abort();
      clearTimeout(timer);
      delay.dispose();
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
      void recorder?.dispose();
      runtime.current = null;
      discardHandler.current = null;
      reconnect.dispose();
      cursors.attach(null);
      cursors.names(null);
      provider?.destroy();
      reportPresence.current?.(null);
      doc?.destroy();
      for (const waiter of flushWaiters.current.splice(0))
        waiter.reject(new SourceSessionError(m.source_edit_save_failed()));
    };
  }, [fileId, actorId, enabled, generation, pendingInput, cursors, frames]);

  // Closing or reloading the tab loses edits only while this device's
  // storage fails and the room has not acknowledged one of them: only then
  // the browser asks first (Q465). In-app navigation never asks; the drafts
  // and the room keep every edit.
  const leaveLoses = storageFailing && (dirty || bufferDirty);
  useEffect(() => {
    if (!leaveLoses) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [leaveLoses]);

  return {
    ...loaded,
    atSizeLimit,
    banner:
      heldRetry && (banner === null || banner === 'delayed')
        ? ('unsynced' as const)
        : banner,
    cursors,
    discardDraft,
    discarding,
    draftsSending,
    error,
    flushHandler,
    frames,
    handoff,
    offlineLimit,
    outdated,
    paused,
    pendingInput,
    readOnly,
    replaced,
    /** The `unsynced` strip's Retry (`RoomProviderConfig.onHeld`), and
     * whether its join is pending. */
    retryHeld: heldRetry?.retry,
    retryingHeld: !!heldRetry?.retrying,
    save,
    slowed,
    status:
      status === 'saved' && (bufferDirty || draftsSending || draftsHeld)
        ? ('saving' as const)
        : status,
    synced,
    unavailable,
    workerClientId,
  };
}
