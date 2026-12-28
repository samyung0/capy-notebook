import * as Y from 'yjs';
import { USE_MSW } from '@/api/auth';
import {
  type DeletedItem,
  deletedItemOf,
  isAccountForbiddenError,
  isApiError,
} from '@/api/client';
import type { MaterialCollaborationToken } from '@/api/types';
import { tabAllowance } from '@/features/collaboration/allowance';
import { setHeld } from '@/features/collaboration/held';
import { MAX_UPDATE_BYTES } from '@/features/collaboration/pieces';
import {
  CLIENT_PROTOCOL,
  tokenClientIds,
} from '@/features/collaboration/protocol';
import { markUpdateAvailable } from '@/lib/appRelease';
import {
  type EditIncidentReporter,
  editIncidentReporter,
  reportOnce,
  storageFailureReason,
} from '@/lib/editIncidents';
import {
  type DraftInfo,
  type DraftMessage,
  type DraftRef,
  type DraftReply,
  type DraftRequest,
  draftsVersion,
  grantsOf,
  MERGE_RUN,
  mergedRows,
  type StorageError,
  versionOf,
} from './draftStore';
import { postDraft } from './draftUpload';

export { draftsVersion } from './draftStore';

/**
 * Unsaved collaborative edits kept on this device (notes, Office and text
 * sources), so they outlive a lost connection, a reload or a closed tab. A row
 * is one session's (one editor mount's) full Yjs state, one of its local
 * updates, or a merged run of them. Rows are deleted only once a receipt
 * covers them (an editor's checkpoint receipt, or the answer to a sweep's
 * send from a page with no editor open on the document): the room's sync
 * alone is not durable.
 *
 * `lineage` names the room state the edits grew from: the room name (a note's
 * `material:<id>:schema:<n>`, a source's `source:<id>:epoch:<n>@<baseSHA>`).
 * Rows of another lineage, or refused ones, are never merged into a live
 * document; they open read-only for copying.
 */
export interface EditDraft {
  /** The room accepted a write of its session: a receipt covered one of the
   * session's own edits, so the room recorded its client id, and an opening
   * editor applies the row and syncs it over its live channel (Q326). */
  accepted?: true;
  /** A source's base (`bases` store), which recovery opens the edits over. */
  base?: string;
  /** Written under a client id no room assigned (`unassigned`, a canvas
   * painted from its copy before its join): that id, which the join renames
   * to the room's (Q38). */
  client?: number;
  data: Uint8Array;
  /** The signed room tokens of the sessions whose edits it holds, each the
   * session's last when the row was written (Q288): a send from any page
   * presents them, and the room grants their client ids again under the
   * reconnect rule. */
  grants?: string[];
  /** A sweep left it for the editor's next open: the service could not take
   * it (it needs the room's state, a piece is over the service's cap, or it
   * is of another lineage or Office base), so no sweep sends it again. */
  held?: true;
  /** The service held it as typing into a block the room deleted
   * (`hidden`, Q237): its pieces say so (Q410). */
  hidden?: true;
  /** `${session}:state`, or `${session}:${seq}` for an update (or a run
   * ending at `seq`), or `${session}:copy`. */
  id: string;
  /** `${actorId}:material:${id}` or `${actorId}:file:${id}`. */
  key: string;
  /** Yjs rows (`state`, `update`), or a note's JSON rows no Yjs reader
   * takes: its saved copy edited before its room joined (`copy`, Q229) and
   * the merge view's pieces (`piece`, Q251), features/notes/merge/. */
  kind: 'state' | 'update' | 'copy' | 'piece';
  /** The room answered late for these edits (a session older than its
   * collection window, in-place GC): they may name units it collected, so
   * they are never applied raw nor sent by a sweep; the next editor merges
   * them (the late path). */
  late?: true;
  lineage: string;
  /** A late row's session (`client`): what its document held as it painted,
   * before its first edit, so the join can tell which early sessions came
   * one after another and which edited beside something they never saw
   * (Q38, review M1 and M2). `earlier`: the temporary ids it painted, oldest
   * first; `state`: the document's state vector then. */
  painted?: { earlier: number[]; state: Uint8Array };
  /** A save refused for good: shown for copying, never merged back. */
  refused?: true;
  /** Its group entered recovery and was reported (edit_incidents): a later
   * open shows it without reporting it again. */
  reported?: true;
  savedAt: number;
  /** The session's local edit count this row covers. */
  seq: number;
  session: string;
  /** The stored version the tab reported when it made the row's edits
   * (in-place collection): a merged row's oldest. A draft send names its
   * group's oldest, and an editor opening the rows reports no newer one. */
  version?: number;
}

type DocOptions = ConstructorParameters<typeof Y.Doc>[0];

export function draftKey(
  actorId: string,
  kind: 'material' | 'file',
  id: string
) {
  return `${actorId}:${kind}:${id}`;
}

/** A source session's draft lineage: its room (the epoch) and base. Text
 * drafts stay compatible across the base hashes of one epoch (a text
 * publication keeps the epoch); Office ones need the same base. */
export function sourceLineage(session: {
  baseSourceSHA256: string;
  room: string;
}) {
  return `${session.room}@${session.baseSourceSHA256}`;
}
export function sameSourceLineage(format: string) {
  return (left: string, right: string) =>
    format === 'text'
      ? left.split('@')[0] === right.split('@')[0]
      : left === right;
}

// Only explicit MSW scenario fixtures use storage: MSW resets its database on
// reload, so any other stored edit belongs to a room that no longer exists.
function stored(key: string) {
  return !USE_MSW || key.split(':').at(-1)?.startsWith('mock-scenario-');
}

const DATABASE = USE_MSW
  ? 'capy-edit-drafts-msw-scenarios'
  : 'capy-edit-drafts';
// The database before notes kept drafts: copied over once, then deleted.
const SOURCE_DATABASE = USE_MSW
  ? 'capy-source-drafts-msw-scenarios'
  : 'capy-source-drafts';

// The drafts worker (draftStore.ts) runs every storage request in the order
// posted: answers resolve `waiting`, a failed append goes to its session.
let worker: Worker | null = null;
// A worker that never answered failed to start (a broken deploy, a blocked
// script): every request fails for this page load rather than restarting it.
let workerFailed: Error | null = null;
let nextRequest = 0;
const waiting = new Map<
  number,
  { reject: (error: Error) => void; resolve: (value: unknown) => void }
>();
const appendFailures = new Map<string, (error: Error) => void>();

function storageError({ message, name }: StorageError) {
  return new DOMException(message, name);
}

function draftWorker(): Worker {
  if (workerFailed) throw workerFailed;
  if (worker) return worker;
  const started = new Worker(
    new URL('./draftStore.worker.ts', import.meta.url),
    { name: 'drafts', type: 'module' }
  );
  let answered = false;
  started.onmessage = ({ data }: MessageEvent<DraftReply>) => {
    answered = true;
    if ('failed' in data) {
      appendFailures.get(data.failed)?.(storageError(data.error));
      return;
    }
    const waiter = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) waiter?.reject(storageError(data.error));
    else waiter?.resolve(data.result);
  };
  // An exception in the worker: what it had not answered is lost, so every
  // waiting request fails and every session hears its appends may be gone
  // (they write the whole document again). One that had run is replaced by
  // the next request; transactions are atomic, so its store is consistent.
  started.onerror = (event) => {
    event.preventDefault();
    const error = new Error('The drafts worker failed');
    started.terminate();
    if (worker === started) worker = null;
    if (!answered) workerFailed = error;
    for (const waiter of waiting.values()) waiter.reject(error);
    waiting.clear();
    for (const failed of appendFailures.values()) failed(error);
  };
  worker = started;
  return started;
}

function post(request: DraftRequest, id?: number) {
  draftWorker().postMessage({
    ...request,
    database: DATABASE,
    id,
    sourceDatabase: SOURCE_DATABASE,
  } satisfies DraftMessage);
}

function call<T = void>(request: DraftRequest): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++nextRequest;
    waiting.set(id, { reject, resolve: resolve as (value: unknown) => void });
    try {
      post(request, id);
    } catch (error) {
      waiting.delete(id);
      reject(error);
    }
  });
}

export function readDrafts(key: string): Promise<EditDraft[]> {
  if (!stored(key)) return Promise.resolve([]);
  return call<EditDraft[]>({ key, op: 'read' });
}

/** A source base stored beside its drafts. */
export function readDraftBase(key: string, base: string) {
  return call<Uint8Array | undefined>({ base, key, op: 'readBase' });
}

/**
 * Opens a source recovery group: its base and the document its rows draw, or
 * settles the group:
 * - a group nothing can draw (a base this device does not hold, a row naming
 *   none, update rows without the whole state they grew from) is deleted and
 *   reported `base_missing` (`dropped`);
 * - a base that failed to read: the group is kept for the next open, since
 *   dropping it would lose edits still stored, and the failure is reported
 *   as `draft_storage_failed`, once per page load (`kept`).
 * A group kept for good this way sorts ahead of later groups of the file,
 * which then wait behind it (draftGroups shows one group per open). The
 * document takes the session's own `docOptions` (sourceDocOptions).
 */
export async function openRecoveryGroup(
  group: EditDraft[],
  report: EditIncidentReporter,
  docOptions: DocOptions
): Promise<{ base: Uint8Array; doc: Y.Doc } | 'dropped' | 'kept'> {
  const [first] = group;
  if (!first) return 'dropped';
  if (first.base !== undefined) {
    let base: Uint8Array | undefined;
    try {
      base = await readDraftBase(first.key, first.base);
    } catch (error) {
      console.warn('Draft storage failed:', error);
      reportOnce(first.id, () =>
        report(
          'draft_storage_failed',
          storageFailureReason(error),
          draftBytes(group)
        )
      );
      return 'kept';
    }
    const doc = base && recoveryDocument(group, docOptions);
    if (base && doc) return { base, doc };
  }
  await deleteDrafts(group).catch((error) =>
    console.warn('Draft storage failed:', error)
  );
  reportOnce(first.id, () =>
    report('draft_unrestorable', 'base_missing', draftBytes(group))
  );
  return 'dropped';
}

/** Write rows, and their source base when it is not stored yet. */
export function putDrafts(rows: EditDraft[], base?: Uint8Array): Promise<void> {
  const kept = rows.filter((row) => stored(row.key));
  if (!kept.length) return Promise.resolve();
  return call({ base, op: 'put', rows: kept });
}

/** Delete exactly these rows: a row rewritten since (a higher `seq` under the
 * same id, another tab's newer state) stays. */
export function deleteDrafts(rows: DraftRef[]): Promise<void> {
  const kept = rows
    .filter((row) => stored(row.key))
    .map(({ id, key, seq }) => ({ id, key, seq }));
  if (!kept.length) return Promise.resolve();
  return call({ op: 'delete', rows: kept });
}

/** Every row of a document, all sessions: its user lost access or it is
 * gone. Resolves to the bytes the deleted rows `counted` held (all of them by
 * default). */
export async function deleteDocumentDrafts(
  key: string,
  counted: (row: DraftInfo) => boolean = () => true
): Promise<number> {
  if (!stored(key)) return 0;
  const deleted = await call<DraftInfo[]>({ key, op: 'deleteDocument' });
  return deleted.reduce((sum, row) => sum + (counted(row) ? row.bytes : 0), 0);
}

/** Every stored draft of an account, all its documents (Q315: the account's
 * deletion was confirmed in this browser). */
export async function deleteAccountDrafts(actorId: string): Promise<void> {
  const documents = await call<Record<string, string[]>>({
    op: 'documents',
    prefix: `${actorId}:`,
  });
  await Promise.all(
    Object.keys(documents).map((key) => deleteDocumentDrafts(key))
  );
}

/** The materials this account holds stored edits for (their content or a
 * quiz's keys), by id. */
export async function draftMaterials(actorId: string): Promise<Set<string>> {
  const documents = await call<Record<string, string[]>>({
    op: 'documents',
    prefix: `${actorId}:material:`,
  });
  return new Set(
    Object.keys(documents).flatMap((key) => documentOf(key)?.id ?? [])
  );
}

/** Deletes the stored edits of a document this account lost (a 404, or a 403
 * not about the account itself), and reports them as discarded, when there
 * were any (edit_incidents). Queued before a live recorder's own discard, it
 * counts that session's rows too. */
export async function dropLostDrafts(
  key: string,
  reason: 'forbidden' | 'not_found',
  report: EditIncidentReporter,
  /** Rows to count; the rest are deleted unreported (another report has
   * them). */
  counted?: (row: DraftInfo) => boolean
) {
  const bytes = await deleteDocumentDrafts(key, counted);
  if (bytes) report('discard_unsaved', reason, bytes);
}

function markDrafts(
  key: string,
  ids: string[],
  ...flags: ('accepted' | 'held' | 'hidden' | 'late' | 'refused' | 'reported')[]
): Promise<void> {
  if (!(stored(key) && ids.length)) return Promise.resolve();
  return call({ flags, ids, key, op: 'mark' });
}

/** Marks these rows of a document reported (edit_incidents). */
export function markDraftsReported(key: string, ids: string[]): Promise<void> {
  return markDrafts(key, ids, 'reported');
}

/** Marks these rows of a document refused: shown for copying, never applied
 * again (a canvas's early edits about to be written anew under another id,
 * Q38). */
export function markDraftsRefused(key: string, ids: string[]): Promise<void> {
  return markDrafts(key, ids, 'refused');
}

/** A row of Yjs updates: every other kind (a note's `copy` and `piece`
 * rows) is JSON that only its own reader takes. */
export const yjsRow = (row: { kind: EditDraft['kind'] }) =>
  row.kind === 'state' || row.kind === 'update';

/** Unsent edits expire 7 days after their last edit (Epo 2026-10-24,
 * human/frontend/error-handling.md), and no sweep sends them: the next open
 * of a note on the device turns them into the merge view's pieces (Q251),
 * never applying them raw; other kinds show them once copy-only with a line
 * that they are too old to sync, then delete them. */
export const DRAFT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** The sessions among `rows` past the expiry: each session's edits expire
 * together, 7 days after its newest row (review r1 L4). */
function expiredSessions(
  rows: readonly { savedAt: number; session: string }[],
  now: number
) {
  const newest = new Map<string, number>();
  for (const { savedAt, session } of rows)
    newest.set(session, Math.max(newest.get(session) ?? savedAt, savedAt));
  return new Set(
    [...newest]
      .filter(([, savedAt]) => now - savedAt > DRAFT_EXPIRY_MS)
      .map(([session]) => session)
  );
}

/**
 * Split a document's rows against the room it opens: `current` merges into
 * the live document; `recovery` is one group (refused rows, one other
 * lineage, or one session's rows past the 7-day expiry) to show read-only
 * first, `refused` and `expired` saying which (`hidden`: rows the service
 * held as typing into a deleted block, a group of their own, Q421). Further
 * groups wait for the next open. `same` compares lineages (text sources ignore the base). Only
 * Yjs rows are split; a note's copy and piece rows go to their own readers.
 * A note turns every recovery group into the merge view's pieces (Q251);
 * other kinds show it copy-only.
 *
 * Rows of this lineage from a session the room never accepted that no draft
 * send delivers (held after one, or with no stored token) join the refused
 * ones when they draw on their own (Epo 2026-10-25, Q360: Q237 and Q251).
 * Ones that need the room's document stay current: the editor applies them,
 * and the room's refusal of them keeps its whole document as a refused
 * group. The drafts worker decides which (its
 * `draws`), so the main thread merges and applies held rows only once, as
 * recovery or as current rows (r5 N5); rows it cannot read stay current.
 * Late rows stay current whoever's session they are: the editor merges them
 * (the late path).
 */
export async function draftGroups(
  all: EditDraft[],
  lineage: string,
  same: (left: string, right: string) => boolean = (left, right) =>
    left === right,
  now = Date.now()
) {
  const rows = all.filter(yjsRow);
  const expired = expiredSessions(rows, now);
  const old = (row: EditDraft) => expired.has(row.session);
  const unsendable = (row: EditDraft) =>
    !old(row) &&
    same(row.lineage, lineage) &&
    !row.refused &&
    !row.accepted &&
    !row.late &&
    (!!row.held || !row.grants?.length);
  const held = rows.filter(unsendable);
  const shown =
    held.length > 0 &&
    !!(await call<boolean | null>({
      op: 'draws',
      rows: held.map(({ id, key, seq }) => ({ id, key, seq })),
    }).catch((error) => {
      console.warn('Draft storage failed:', error);
      return null;
    }));
  const refused = (row: EditDraft) =>
    !!row.refused || (shown && unsendable(row));
  const first = rows.find(
    (row) => old(row) || refused(row) || !same(row.lineage, lineage)
  );
  const stale = !!first && old(first);
  let recovery: EditDraft[] = [];
  if (first)
    recovery = stale
      ? rows.filter(
          (row) =>
            row.session === first.session && same(row.lineage, first.lineage)
        )
      : rows.filter(
          (row) =>
            same(row.lineage, first.lineage) &&
            refused(row) === refused(first) &&
            !!row.hidden === !!first.hidden
        );
  return {
    current: rows.filter(
      (row) => !(old(row) || refused(row)) && same(row.lineage, lineage)
    ),
    expired: stale,
    hidden: !stale && !!first?.hidden,
    recovery,
    refused: !stale && !!first && refused(first),
  };
}

/** An expired group shown copy-only goes at once, so it shows once; its
 * loss is reported. */
export function dropExpiredGroup(
  group: EditDraft[],
  report: EditIncidentReporter
) {
  report('draft_unrestorable', 'expired', draftBytes(group));
  void deleteDrafts(group).catch((error) =>
    console.warn('Draft storage failed:', error)
  );
}

/** The bytes a group of rows holds (edit_incidents sizes). */
export function draftBytes(rows: readonly EditDraft[]) {
  return rows.reduce((sum, row) => sum + row.data.byteLength, 0);
}

/**
 * Reports a recovery group entering recovery, once: its rows are marked
 * `reported`, so an open in a later page load shows it without reporting it
 * again (Discard deletes them, mark and all). A group with an unmarked row is
 * a new episode (a marked row the epoch kept, then newer edits) and is
 * reported. A group of another lineage is `reopen`. This lineage's copy-only
 * group (`refused` from draftGroups) reports only its held rows (`held`,
 * Q360): they were never sent, so no service log has them, while refused
 * rows were recorded when the service refused them.
 */
export function reportRecoveryGroup(
  group: EditDraft[],
  report: EditIncidentReporter,
  refused: boolean
) {
  const rows = group.filter((row) => !row.refused);
  const [first] = rows;
  if (!first || rows.every((row) => row.reported)) return;
  reportOnce(first.id, () => {
    report('other_epoch_draft', refused ? 'held' : 'reopen', draftBytes(rows));
    void markDraftsReported(
      first.key,
      rows.map((row) => row.id)
    ).catch((error) => console.warn('Draft storage failed:', error));
  });
}

/** Apply rows into a document as one update (states first). Updates whose
 * base the document lacks stay pending until the room's sync brings it. */
export function applyDrafts(doc: Y.Doc, rows: EditDraft[], origin: unknown) {
  if (!rows.length) return;
  Y.applyUpdate(doc, mergedRows(rows), origin);
}

/** A deleted item's stored edits as one document (Q39, Q42), drawn from the
 * rows alone: every session's rows of one lineage (and, for a source, one
 * base), applied whole, the group edited last first. A board's hidden edits
 * (Q33, a copy of its early board with what still showed deleted) are a
 * group of their own: merged with the session's, they would delete that
 * content from the drawing. A group none of whose rows the document can
 * place without the room's state is passed over for the next. The group's
 * newest row says its base; `rows` are the group's rows the document holds,
 * the only ones its Discard or Download deletes: an update still pending in
 * it (a crashed online session's, on the room's state) stays for the next
 * page load's offer. Null when no group places anything. */
export function deletedDocument(
  rows: readonly EditDraft[],
  docOptions?: DocOptions
): { doc: Y.Doc; newest: EditDraft; rows: EditDraft[] } | null {
  const groups = new Map<string, EditDraft[]>();
  for (const row of rows.filter(yjsRow)) {
    const group = `${row.lineage}\n${row.base ?? ''}\n${!!row.hidden}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  const newestOf = (group: EditDraft[]) =>
    group.reduce((last, row) => (row.savedAt > last.savedAt ? row : last));
  const ordered = [...groups.values()].sort(
    (a, b) => newestOf(b).savedAt - newestOf(a).savedAt
  );
  for (const group of ordered) {
    const doc = new Y.Doc(docOptions);
    applyDrafts(doc, group, null);
    const holds = holder(doc);
    const drew = group.filter((row) => holds(row.data));
    if (drew.length) return { doc, newest: newestOf(group), rows: drew };
    doc.destroy();
  }
  return null;
}

/** What a deleted item's open page shows of its stored edits, or its
 * Download drew (Q39, Q42). Its Discard or Download deletes only those rows
 * (`shownRows`); the rest stay for the next page load's offer. */
export interface ShownDrafts {
  /** The document shown: drawn from `rows`, or an open session's own. */
  doc?: Y.Doc;
  /** The rows drawn, as they were (a row rewritten since stays). Without
   * them, the Yjs rows whose every edit the open session's `doc` holds. */
  rows?: readonly EditDraft[];
}

/** Whether `doc` holds everything an update adds: each of its structs (a
 * client's clocks up to its last) and each deletion. */
function holder(doc: Y.Doc) {
  const clocks = Y.decodeStateVector(Y.encodeStateVector(doc));
  const deleted = Y.createDeleteSetFromStructStore(doc.store).clients;
  // Whether a client's clocks from `clock` up to `end` are all deleted.
  const covered = (client: number, clock: number, end: number) => {
    const ranges = deleted.get(client) ?? [];
    let from = clock;
    while (from < end) {
      const range = rangeAt(ranges, from);
      if (!range) return false;
      from = range.clock + range.len;
    }
    return true;
  };
  return (data: Uint8Array) => {
    for (const [client, clock] of Y.parseUpdateMeta(data).to)
      if ((clocks.get(client) ?? 0) < clock) return false;
    for (const [client, ranges] of Y.decodeUpdate(data).ds.clients)
      for (const { clock, len } of ranges)
        if (!covered(client, clock, clock + len)) return false;
    return true;
  };
}

/** The deleted range holding `clock`, of ranges in clock order. */
function rangeAt(ranges: { clock: number; len: number }[], clock: number) {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle];
    if (range.clock + range.len <= clock) low = middle + 1;
    else if (range.clock > clock) high = middle - 1;
    else return range;
  }
  return null;
}

/** The rows of `stored` that `shown` shows: the rows it drew, as they were,
 * or else the Yjs rows whose every edit its open session's document has. */
export function shownRows(
  stored: readonly EditDraft[],
  shown: ShownDrafts
): EditDraft[] {
  if (shown.rows) {
    const drawn = new Set(shown.rows.map((row) => `${row.id}\n${row.seq}`));
    return stored.filter((row) => drawn.has(`${row.id}\n${row.seq}`));
  }
  const holds = shown.doc ? holder(shown.doc) : null;
  return stored.filter((row) => yjsRow(row) && !!holds?.(row.data));
}

/** Deletes the rows of the document `key` that `shown` holds; resolves their
 * bytes. */
export async function deleteShownDrafts(
  key: string,
  shown: ShownDrafts
): Promise<number> {
  const rows = shownRows(await readDrafts(key), shown);
  await deleteDrafts(rows);
  return draftBytes(rows);
}

/** A recovery group as one document, or null when it cannot be drawn: update
 * rows whose base was never stored (a tab closed online, then the room moved). */
export function recoveryDocument(
  rows: EditDraft[],
  docOptions?: DocOptions
): Y.Doc | null {
  const doc = new Y.Doc(docOptions);
  applyDrafts(doc, rows, null);
  if (doc.store.pendingStructs || doc.store.pendingDs) {
    doc.destroy();
    return null;
  }
  return doc;
}

// The whole-state retry's floor while storage keeps failing (2026-10-07).
const RETRY_MS = 5000;

// Web Locks: a document an editor records (shared: several tabs may edit it),
// each recording session's own rows (Q420), and the one sweep that runs at a
// time in this browser.
const documentLock = (key: string) => `capy-drafts:${key}`;
const SESSION_LOCK = 'capy-draft-session:';
const SWEEP_LOCK = 'capy-drafts-sweep';

function webLocks(): LockManager | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator.locks;
}

// The locks this page holds, by name and count: a sweep skips a document an
// editor or page here holds where the browser has no Web Locks too.
const heldHere = new Map<string, number>();

/** Holds a lock until the returned release (an editor's session): a sweep
 * skips the documents an editor holds, a late merge the sessions. */
function holdLock(name: string, mode: LockMode): () => void {
  heldHere.set(name, (heldHere.get(name) ?? 0) + 1);
  let released = false;
  const forget = () => {
    if (released) return;
    released = true;
    const count = (heldHere.get(name) ?? 1) - 1;
    if (count) heldHere.set(name, count);
    else heldHere.delete(name);
  };
  const locks = webLocks();
  if (!locks) return forget;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  void locks.request(name, { mode }, () => held).catch(() => undefined);
  return () => {
    forget();
    release();
  };
}

/** Deletes the rows of the document `key` that `pick` takes, as stored now,
 * unless an editor or a page holds the document, here or (with Web Locks) in
 * another tab: a deleted item's toast acts only on what it offered, never on
 * the edits of a session opened since (a restore, Q40). Resolves the bytes
 * deleted, or null when the document is held. */
export async function deleteUnheldDrafts(
  key: string,
  pick: (row: EditDraft) => boolean
): Promise<number | null> {
  if (heldHere.has(documentLock(key))) return null;
  const run = async () => {
    const rows = (await readDrafts(key)).filter(pick);
    await deleteDrafts(rows);
    return draftBytes(rows);
  };
  const locks = webLocks();
  if (!(locks && stored(key))) return run();
  return locks.request(documentLock(key), { ifAvailable: true }, (lock) =>
    lock ? run() : null
  );
}

/** Whether an editor or a page here holds the document `key`. */
export const draftDocumentHeld = (key: string) =>
  heldHere.has(documentLock(key));

/** Whether an editor or a page here holds a document of `actorId`'s material
 * `id`: its content or a quiz's keys. */
export const materialHeldHere = (actorId: string, id: string) =>
  [
    draftKey(actorId, 'material', id),
    `${draftKey(actorId, 'material', id)}:keys`,
  ].some(draftDocumentHeld);

/** Holds a document as an editor does, until the returned release: a page
 * showing a deleted item's unsent edits (Q39) is their one owner, so no sweep
 * offers or deletes them meanwhile. */
export function holdDraftDocument(key: string): () => void {
  return stored(key) ? holdLock(documentLock(key), 'shared') : () => undefined;
}

/** Takes `name` when no one holds it, until the returned release; null when
 * another holds it. Taken at once where the browser has no Web Locks. */
function takeLock(name: string): Promise<(() => void) | null> {
  const locks = webLocks();
  if (!locks) return Promise.resolve(() => undefined);
  return new Promise((resolve) => {
    void locks
      .request(name, { ifAvailable: true, mode: 'exclusive' }, (lock) => {
        if (!lock) {
          resolve(null);
          return;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(() => resolve(null));
  });
}

/** The late rows of sessions no open tab records, their sessions' locks
 * taken until `release`: a canvas that paints an earlier session's late rows
 * renames them at its join, so no other tab may paint them meanwhile (Q38,
 * review m1). Late rows whose lock another holds are left out. Without Web
 * Locks every row is taken, as Q420 accepts for notes. */
export async function claimLateRows(rows: EditDraft[]) {
  const sessions = [
    ...new Set(rows.filter((row) => row.late).map((row) => row.session)),
  ];
  const taken = await Promise.all(
    sessions.map((session) => takeLock(SESSION_LOCK + session))
  );
  const held = new Set(sessions.filter((_, at) => taken[at]));
  return {
    release: () => {
      for (const release of taken) release?.();
    },
    rows: rows.filter((row) => !row.late || held.has(row.session)),
  };
}

/** The sessions an open tab records now (their locks held): a late merge
 * leaves their rows alone (Q406, Q420). None where the browser has no Web
 * Locks, which may then merge another open tab's rows (Q420). */
export async function heldDraftSessions(): Promise<ReadonlySet<string>> {
  const snapshot = await webLocks()
    ?.query()
    .catch(() => undefined);
  return new Set(
    (snapshot?.held ?? []).flatMap(({ name }) =>
      name?.startsWith(SESSION_LOCK) ? [name.slice(SESSION_LOCK.length)] : []
    )
  );
}

let persistenceRequested = false;
/** Ask once per page load for storage the browser will not evict under
 * pressure, where asking is silent: Firefox shows a permission prompt, so it
 * is skipped there. Safari still deletes script storage after 7 days without
 * a visit, and private windows delete it on close. */
function requestPersistence() {
  if (persistenceRequested) return;
  persistenceRequested = true;
  if (navigator.userAgent.includes('Firefox')) return;
  void navigator.storage?.persist?.().catch(() => undefined);
}

export interface DraftRecorderOptions {
  /** Rows of earlier sessions applied into `doc`: they count as edit 1. */
  adopted?: EditDraft[];
  /** A source's base, stored once beside its rows; its bytes may still be
   * downloading (the room opens meanwhile), and a whole-document write then
   * waits for them. */
  base?: { sha: string; bytes: Uint8Array | Promise<Uint8Array> };
  /** Releases the locks of the sessions whose late rows it adopted
   * (`claimLateRows`), as its own go. */
  claimed?: () => void;
  doc: Y.Doc;
  /** Updates not to record: the room's own and restores. */
  ignore: (origin: unknown) => boolean;
  key: string;
  /** Unsaved bytes this device holds before `onLimit(true)`, while
   * disconnected: the host then stops taking edits (nothing is dropped). */
  limitBytes: number;
  /** The bound counts the whole state the edits make (a source's state cap)
   * rather than this session's unsaved updates (a note). */
  limitsState?: boolean;
  lineage: string;
  onLimit?: (over: boolean) => void;
  /** Restored rows the room's document cannot place went at a receipt: the
   * host tells the user edits were lost (r6 N1). */
  onLost?: () => void;
  /** Whether the last write reached storage (false: private mode, a full
   * disk). Editing goes on either way. */
  onStorage?: (ok: boolean) => void;
  /** What the document held as this session painted (`EditDraft.painted`),
   * kept on its late rows. */
  painted?: EditDraft['painted'];
  /** Reports a failing draft store and each offline episode, after the
   * reconnect (edit_incidents). */
  report?: EditIncidentReporter;
  /** The session's last signed room token, which its rows keep (Q288). */
  token?: () => string | undefined;
  /** While true the document writes under a client id no room assigned (a
   * canvas painted from its device copy before its join, Q31): its rows are
   * marked `late` and name that id (`client`), so no open applies them raw
   * and no sweep sends them; the join renames it to its assigned id (Q38). */
  unassigned?: () => boolean;
  /** The stored version the tab reports now (`RoomProvider`), which each
   * row keeps (in-place collection). */
  version?: () => number | undefined;
}

/**
 * Records a session's unsaved work as it happens: each local update is one
 * row, posted to the drafts worker as it arrives, and the whole document is
 * one `state` row written once per offline episode, at unmount and
 * `pagehide`, and after a failed write: the base later updates need when they
 * open in recovery. The host reports the connection (`disconnected` once it
 * treats the room as unreachable, `connected` on sync) and each receipt
 * (`covered` with the highest local edit count it acknowledges, read from
 * `sequence` when the checkpoint was requested).
 */
export function recordDrafts({
  adopted = [],
  base,
  claimed,
  doc,
  ignore,
  key,
  limitBytes,
  limitsState = false,
  lineage,
  onLimit,
  onLost,
  onStorage,
  painted,
  report,
  token,
  unassigned,
  version,
}: DraftRecorderOptions) {
  const session = crypto.randomUUID();
  const keep = stored(key);
  const start = adopted.length ? 1 : 0;
  let sequence = start;
  let covered = 0;
  let pendingAdopted = adopted;
  // This session's update rows no receipt covered yet, and their bytes.
  let updates: { seq: number; bytes: number }[] = [];
  // Update rows written since the last merge of a run of them.
  let unmerged: number[] = [];
  let updateBytes = 0;
  // The last whole state written, and the bytes of the update rows written
  // after it that no receipt covered.
  let state: { seq: number; bytes: number } | null = null;
  let sinceState = 0;
  // While storage fails, the whole document is retried at most every
  // RETRY_MS (human/frontend/error-handling.md, 2026-10-07).
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastWhole = Number.NEGATIVE_INFINITY;
  let offline = false;
  // The offline episode is a draft send's hold (`disconnected(true)`).
  let quiet = false;
  // A receipt covered one of this session's own edits (Q326).
  let accepted = false;
  // How the current offline episode started (its incident reason).
  let offlineReason: 'browser_offline' | 'unreachable' = 'unreachable';
  // A storage failure while offline, reported once the room is back.
  let heldStorageReport: (() => void) | null = null;
  let snapshotDue = false;
  // A write failed: storage may lack anything since, so the next write holds
  // the whole state, and storage reads as working only once that lands.
  let gap = false;
  let over = false;
  let stopped = false;
  let storageOk = true;
  // Whether the last whole write (`stored`, or the one row `keepAs` keeps)
  // landed.
  let landing: Promise<boolean> | null = null;
  // The rows are flagged refused for a rename under way (`flagCopyOnly`):
  // rows written from now on are too.
  let copyOnly = false;
  // While this session records, a sweep leaves the document alone and another
  // tab's late merge its rows (Q420).
  const releaseDocument = keep
    ? holdLock(documentLock(key), 'shared')
    : () => undefined;
  const releaseSession = keep
    ? holdLock(SESSION_LOCK + session, 'exclusive')
    : () => undefined;
  // This session's last edit: a row rewritten from its edits keeps that date,
  // so the 7-day expiry runs from it (Q420).
  let lastEdit = Number.NEGATIVE_INFINITY;
  const adoptedAt = () =>
    pendingAdopted.reduce(
      (at, adopted) => Math.max(at, adopted.savedAt),
      Number.NEGATIVE_INFINITY
    );
  const dated = (at: number) => (Number.isFinite(at) ? at : Date.now());

  const row = (
    kind: EditDraft['kind'],
    seq: number,
    data: Uint8Array,
    flag: 'late' | 'refused' | undefined = copyOnly
      ? 'refused'
      : unassigned?.()
        ? 'late'
        : undefined,
    savedAt = Date.now()
  ): EditDraft => ({
    ...grantsOf(token?.()),
    ...(accepted && { accepted }),
    ...versionOf(version?.()),
    ...(unassigned?.() && {
      client: doc.clientID,
      ...(painted && { painted }),
    }),
    data,
    id: kind === 'state' ? `${session}:state` : `${session}:${seq}`,
    key,
    kind,
    lineage,
    savedAt,
    seq,
    session,
    ...(base && { base: base.sha }),
    ...(flag && { [flag]: true as const }),
  });
  // Rows go out in order once the base is in; until then a write waits for
  // it. A base that failed to download is not stored: the rows still are.
  let baseReady = base?.bytes instanceof Promise ? undefined : base?.bytes;
  const basePending =
    base?.bytes instanceof Promise
      ? base.bytes.then(
          (bytes) => {
            baseReady = bytes;
          },
          () => {}
        )
      : null;
  const putWithBase = (rows: EditDraft[]) =>
    baseReady || !basePending
      ? putDrafts(rows, baseReady)
      : basePending.then(() => putDrafts(rows, baseReady));
  // What the offline bound counts.
  const boundBytes = () =>
    limitsState ? (state?.bytes ?? 0) + sinceState : updateBytes;
  // What the device holds unsaved for this document (edit_incidents sizes):
  // this session's updates no receipt covered, and the adopted rows.
  const heldBytes = () => updateBytes + draftBytes(pendingAdopted);
  const unsavedWork = () => sequence > Math.max(covered, start);
  const checkLimit = () => {
    if (offline && !over && boundBytes() > limitBytes) {
      over = true;
      onLimit?.(true);
    }
  };
  const failed = (error: unknown) => {
    console.warn('Draft storage failed:', error);
    gap = true;
    retryWhole();
    if (!storageOk) return;
    storageOk = false;
    onStorage?.(false);
    const reason = storageFailureReason(error);
    const bytes = heldBytes();
    const send = () => report?.('draft_storage_failed', reason, bytes);
    if (offline) heldStorageReport = send;
    else send();
  };
  // Only a whole document that lands says storage works again: deletes go
  // through on a full disk too.
  const write = (work: Promise<unknown>, whole = false) =>
    work.then(() => {
      if (!whole) return;
      gap = false;
      if (storageOk) return;
      storageOk = true;
      onStorage?.(true);
    }, failed);
  if (keep) appendFailures.set(session, failed);

  // `data`: the document's state as encoded already.
  const writeState = (data = Y.encodeStateAsUpdate(doc)) => {
    state = { bytes: data.length, seq: sequence };
    sinceState = 0;
    snapshotDue = false;
    lastWhole = Date.now();
    if (offline) requestPersistence();
    return write(putWithBase([row('state', sequence, data)]), true);
  };
  // A write failed: the whole document holds what it lost, tried at once and
  // then at most every RETRY_MS while storage keeps failing, and only while
  // something is unsaved (a saved document needs no row).
  function retryWhole() {
    if (retry || stopped) return;
    retry = setTimeout(
      () => {
        retry = undefined;
        if (gap && !stopped && !over && unsavedWork()) void writeState();
      },
      Math.max(0, lastWhole + RETRY_MS - Date.now())
    );
  }
  // The whole document now, when unsaved work outgrew the last one written
  // (past the offline bound nothing more is stored: the editor stopped).
  const snapshot = () =>
    !stopped && !over && unsavedWork() && state?.seq !== sequence
      ? writeState()
      : Promise.resolve();

  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (stopped || ignore(origin)) return;
    sequence++;
    lastEdit = Date.now();
    // Past the offline bound the editor stopped taking edits; anything that
    // still arrives stays in memory and syncs on reconnect.
    if (over) return;
    updates.push({ bytes: update.length, seq: sequence });
    updateBytes += update.length;
    sinceState += update.length;
    if (keep)
      try {
        post({ op: 'append', row: row('update', sequence, update) });
        unmerged.push(sequence);
        if (unmerged.length === MERGE_RUN) {
          post({ op: 'merge', rows: unmerged.map(updateRow) });
          unmerged = [];
        }
      } catch (error) {
        failed(error);
      }
    if (snapshotDue) void writeState();
    else if (gap) retryWhole();
    checkLimit();
    if (offline) requestPersistence();
  };
  doc.on('update', onUpdate);
  const onPageHide = () => void snapshot();
  if (typeof window !== 'undefined')
    window.addEventListener('pagehide', onPageHide);

  // No more recording; the locks stay until `stop`.
  const quit = () => {
    stopped = true;
    clearTimeout(retry);
    doc.off('update', onUpdate);
    if (typeof window !== 'undefined')
      window.removeEventListener('pagehide', onPageHide);
  };
  const stop = () => {
    quit();
    releaseDocument();
    releaseSession();
    claimed?.();
    appendFailures.delete(session);
  };
  const updateRow = (seq: number): DraftRef => ({
    id: `${session}:${seq}`,
    key,
    seq,
  });
  const stateRow = (seq: number): DraftRef => ({
    id: `${session}:state`,
    key,
    seq,
  });
  // Every row this session wrote or adopted, as written.
  const ownRows = () => [
    ...updates.map((item) => updateRow(item.seq)),
    ...(state ? [stateRow(state.seq)] : []),
    ...pendingAdopted,
  ];
  /** `data` (what a merge would hide) as one refused row flagged hidden,
   * kept for copying (Q237, Q410); resolves its row, or null when it could
   * not be stored. */
  const keepHidden = async (data: Uint8Array): Promise<DraftRef | null> => {
    const kept = {
      ...row('state', sequence, data, 'refused', dated(adoptedAt())),
      hidden: true as const,
      id: `${session}:hidden`,
    };
    try {
      await putWithBase([kept]);
    } catch (error) {
      failed(error);
      return null;
    }
    return { id: kept.id, key: kept.key, seq: kept.seq };
  };
  // The whole document (or `data`) as one row flagged `flag` in place of
  // every row this session wrote or adopted, dated as the newest of them
  // (or `savedAt`), with `beside`, and no more recording.
  const keepAs = (
    flag: 'late' | 'refused',
    data = Y.encodeStateAsUpdate(doc),
    savedAt = dated(Math.max(lastEdit, adoptedAt())),
    beside: EditDraft[] = []
  ): EditDraft => {
    const previous = ownRows();
    stop();
    const kept = row('state', sequence, data, flag, savedAt);
    // The delete goes first: `kept` may take the id and seq of a row it
    // deletes.
    const deleted = deleteDrafts(previous);
    const put = putWithBase([kept, ...beside]);
    landing = put.then(
      () => true,
      () => false
    );
    void write(Promise.all([deleted, put]));
    return kept;
  };

  return {
    /** Rows an opening editor applied after it began recording (a draft
     * send that has not settled in time, Q327): they go with this
     * session's own rows, as rows adopted at its start do. */
    adopt(rows: EditDraft[]) {
      pendingAdopted = [...pendingAdopted, ...rows];
    },
    connected() {
      heldStorageReport?.();
      heldStorageReport = null;
      if (offline && !quiet)
        report?.('offline_episode', offlineReason, heldBytes());
      offline = false;
      quiet = false;
      snapshotDue = false;
      if (over) {
        over = false;
        onLimit?.(false);
      }
    },
    /** A receipt acknowledged every edit up to `seq`: delete what it covers.
     * The state row stays while newer edits still need it as their base. */
    covered(seq: number) {
      if (seq <= covered) return Promise.resolve();
      covered = Math.min(seq, sequence);
      // Restored steps the room's document cannot place (their base is
      // gone) are reported before they go, never dropped silently (Q237,
      // Q360).
      if (
        pendingAdopted.length &&
        (doc.store.pendingStructs || doc.store.pendingDs)
      ) {
        report?.(
          'draft_unrestorable',
          'base_missing',
          draftBytes(pendingAdopted)
        );
        onLost?.();
      }
      const done: DraftRef[] = [...pendingAdopted];
      pendingAdopted = [];
      updates = updates.filter((item) => {
        if (item.seq > covered) return true;
        updateBytes -= item.bytes;
        if (!state || item.seq > state.seq) sinceState -= item.bytes;
        done.push(updateRow(item.seq));
        return false;
      });
      if (sequence <= covered) {
        if (state) done.push(stateRow(state.seq));
        state = null;
        sinceState = 0;
        // Everything is saved: nothing a failed write lost is missing.
        gap = false;
        clearTimeout(retry);
        retry = undefined;
      }
      // The room took one of this session's own edits, so it recorded the
      // session's id: its rows apply over the live channel at a later open
      // (Q326). Adopted rows (edit 1) are other sessions'.
      if (!accepted && covered > start) {
        accepted = true;
        const kept = updates.map((item) => updateRow(item.seq).id);
        if (state) kept.push(stateRow(state.seq).id);
        return write(
          Promise.all([deleteDrafts(done), markDrafts(key, kept, 'accepted')])
        );
      }
      return write(deleteDrafts(done));
    },
    /** Unsaved work is discarded (the room turned read-only, or recovery was
     * left): delete what this session wrote or adopted, and stop. */
    discard() {
      const previous = ownRows();
      stop();
      return write(deleteDrafts(previous));
    },
    /** The room is unreachable: edits from now on are what this device alone
     * holds, so the whole document is written once and the bound applies.
     * `held`: stored steps wait for the draft send (Q327), an episode that
     * is no editing incident, even if the browser goes offline in it
     * (Q360). */
    disconnected(held = false) {
      if (!offline) quiet = held;
      offline = true;
      offlineReason =
        navigator.onLine === false ? 'browser_offline' : 'unreachable';
      snapshotDue = true;
      // The base the episode's update rows need, even past the bound.
      void snapshot();
      checkLimit();
    },
    /** Write the whole document when unsaved work remains (a remount into
     * recovery reads it), and stop. */
    dispose() {
      const done = snapshot();
      stop();
      return done;
    },
    /** A canvas's early edits are renamed to the room's id next (Q38), and
     * the same edits under two ids would go in twice: every row this session
     * wrote or adopted, and any it writes from now on, is flagged refused
     * first, so no later open applies them again; they open only for
     * copying until a stored renamed edit stands for them (`discard`).
     * Resolves whether the flags landed; when they did not, the rows stay as
     * they were. */
    async flagCopyOnly(): Promise<boolean> {
      copyOnly = true;
      try {
        await markDrafts(
          key,
          ownRows().map((row) => row.id),
          'refused'
        );
        return true;
      } catch (error) {
        copyOnly = false;
        failed(error);
        return false;
      }
    },
    /** Another session records the document from now on (a canvas's early
     * edits renamed in place, Q38): this one stops recording and keeps its
     * rows, and its locks, until `discard` (or `dispose`, which writes
     * nothing more). */
    handOver: quit,
    keepHidden,
    /** The room answered late (in-place GC): keep the whole document (or
     * `data`, the old document a re-author merges anew) as one late row,
     * which the next editor merges, and stop recording. Returns
     * that row, dated as its newest edit (past the 7-day expiry it becomes
     * pieces, Q413). A re-author passes its drafts' date (`savedAt`) and the
     * sequence its merge applied at (`since`): edits made after it stay
     * whole beside the late row as one refused row, the next open's pieces,
     * under a session of their own so each keeps its expiry (Q451). */
    late(data?: Uint8Array, savedAt?: number, since?: number): EditDraft {
      const own = crypto.randomUUID();
      const beside =
        since !== undefined && sequence > since
          ? [
              {
                ...row(
                  'state',
                  sequence,
                  Y.encodeStateAsUpdate(doc),
                  'refused',
                  dated(lastEdit)
                ),
                id: `${own}:state`,
                session: own,
              },
            ]
          : [];
      return keepAs('late', data, savedAt, beside);
    },
    /** A save refused for good: keep the whole document (or `data`, the
     * document the edits are in) as one refused row (shown for copying,
     * never merged) and stop recording. Returns that row, which a later
     * delete (queued after the write) removes. */
    refuse(data?: Uint8Array): DraftRef {
      return keepAs('refused', data);
    },
    /** The document's early edits were renamed in place to this session's
     * id (a canvas, Q38), which no update told: they count as this
     * session's next edit, and `data`, the document's whole state, is
     * written now. Resolves whether it landed. */
    renamed(data: Uint8Array): Promise<boolean> {
      sequence++;
      lastEdit = Date.now();
      landing = writeState(data).then(() => !gap);
      return landing;
    },
    /** Local edits so far (1 for adopted rows): a checkpoint request
     * records it. */
    get sequence() {
      return sequence;
    },
    session,
    /** Write the whole document now if unsaved work outgrew the last one:
     * edits about to open in recovery. */
    snapshot,
    /** Writes the whole document now and resolves whether it landed (a
     * canvas's renamed edits then stand for the rows they came from, Q38);
     * once recording stopped, whether the last whole write did (the row
     * `refuse` or `late` keeps, or the last `stored` or `renamed`). */
    async stored(): Promise<boolean> {
      if (stopped) return (await landing) ?? false;
      landing = writeState().then(() => !gap);
      return landing;
    },
    /** A late merge's update is applied (recorded as this session's edit):
     * the adopted rows it stands for go now rather than at a receipt, so a
     * reload never merges them again, and `hidden` (a document of the text
     * the merge would hide) stays as one refused row flagged hidden, which
     * the next open shows as the merge view's pieces.
     * That row (dated as the adopted rows, Q420) is written first, then the
     * merged document whole unless nothing was merged (`merged` false: the
     * document already held every edit), and the adopted rows go only once
     * both landed (review r3 L5); resolves whether the hidden row did. When
     * the whole document did not land the adopted rows stay for the receipt
     * that covers them. */
    async supersede(hidden?: Uint8Array, merged = true): Promise<boolean> {
      if (hidden && !(await keepHidden(hidden))) return false;
      if (merged) await writeState();
      if (gap) return true;
      const previous = pendingAdopted;
      pendingAdopted = [];
      void write(deleteDrafts(previous));
      return true;
    },
    get unsaved() {
      return sequence > covered;
    },
    /** What this device holds unsaved for the document: this session's
     * update rows no receipt covered, and the rows it adopted. */
    get unsavedBytes() {
      return heldBytes();
    },
  };
}

export type DraftRecorder = ReturnType<typeof recordDrafts>;

/** Whether the server says this account no longer has the document: a 404,
 * or a 403 that is not about the account itself (suspended, deletion
 * pending), which keeps the drafts. A deleted item (410, Q41) is neither:
 * its drafts are offered (`deletedItemOf`). */
function goneReason(error: unknown) {
  if (!isApiError(error)) return null;
  if (error.status === 404) return 'not_found';
  return error.status === 403 && !isAccountForbiddenError(error)
    ? 'forbidden'
    : null;
}

/** A document's room token, as its editor fetches it. */
type RoomToken = Pick<
  MaterialCollaborationToken,
  'access' | 'room' | 'token' | 'url'
>;

export interface SweepApi {
  post: (path: string, body: unknown) => Promise<unknown>;
}

/**
 * The document a stored key names: `${actor}:material:${id}` (a note, a
 * flashcard set, a quiz's content), `${actor}:material:${id}:keys` (a quiz's
 * keys, live-items) or `${actor}:file:${id}`.
 */
function documentOf(
  key: string
): { id: string; keys: boolean; kind: 'material' | 'file' } | null {
  const [, kind, id, part] = key.split(':');
  if ((kind !== 'material' && kind !== 'file') || !id) return null;
  if (part !== undefined && !(kind === 'material' && part === 'keys'))
    return null;
  return { id, keys: part === 'keys', kind };
}

function roomToken(
  api: SweepApi,
  kind: 'material' | 'file',
  id: string,
  keys: boolean
) {
  return api.post(
    `/${kind === 'material' ? 'materials' : 'files'}/${id}/collaboration-token`,
    keys ? { document: 'keys' } : {}
  ) as Promise<RoomToken>;
}

/**
 * What sending one group of rows came to:
 * - `sent`: a store holds it (the answer is the receipt for every row sent);
 * - `refused`: over a limit or not an update a writer may send;
 * - `waits`: only the editor can send it (a piece over the service's cap or
 *   its memory limit, a base the room lacks, another lineage or Office base),
 *   at the file's next open; `hidden` too, its rows marked as typing into a deleted block;
 * - `later`: the service answered something else (unavailable, failing,
 *   lost access): tried again at the next page load;
 * - `busy`: another group of pieces of the user's is unfinished, in any
 *   room (one at a time, Epo 2026-11-23): tried again `BUSY_RETRY_MS`
 *   later, silently;
 * - `late`: the rows grew from a state older than the room's collection
 *   window (in-place GC): the editor merges them at the file's next open;
 * - `retry`: no answer (offline), the rows changed, or the user is in a
 *   timeout (`too_fast`, Epo 2026-10-18): tried at the next trigger;
 * - `outdated`: the service refuses this build's client protocol (Capy was
 *   updated): nothing more goes until the page reloads, and no row changes.
 */
type Sent =
  | 'sent'
  | 'refused'
  | 'waits'
  | 'hidden'
  | 'late'
  | 'later'
  | 'retry'
  | 'busy'
  | 'outdated';

/** How long a group answered `busy` waits for its next try (Epo
 * 2026-11-23). */
export const BUSY_RETRY_MS = 10_000;

// Set once a send was refused as outdated: sweeps stop for the page load.
let outdated = false;

/** The most stored tokens one send presents (the service reads as many). */
const MAX_GRANTS = 16;

/** A group's stored tokens, newest first, one per client id they offer (a
 * session's refreshed tokens all offer its id, Q322 N4), at most
 * MAX_GRANTS. A token that offers none is left out. */
function groupGrants(group: DraftInfo[]) {
  const byId = new Map<number, string>();
  for (const row of [...group].sort((a, b) => b.savedAt - a.savedAt))
    for (const token of [...(row.grants ?? [])].reverse()) {
      let id: number;
      try {
        id = tokenClientIds(token).clientId;
      } catch {
        continue;
      }
      if (!byId.has(id)) byId.set(id, token);
    }
  return [...byId.values()].slice(0, MAX_GRANTS);
}

/** A document's rows its room takes now: Yjs rows (never a note's copy),
 * not refused, not left for the editor (`held`, and `late` unless a late
 * note editor tries them clean, Q436), of the token's room, one group per
 * lineage (an Office file's rows of another base go apart), with the newest
 * of their stored tokens. */
function sendableGroups(rows: DraftInfo[], room: string, late = false) {
  // An expired session's rows wait for the next open, which shows them once.
  const expired = expiredSessions(rows, Date.now());
  const groups = new Map<string, DraftInfo[]>();
  for (const row of rows) {
    if (!yjsRow(row)) continue;
    if (
      row.refused ||
      row.held ||
      (row.late && !late) ||
      row.lineage.split('@')[0] !== room
    )
      continue;
    if (expired.has(row.session)) continue;
    groups.set(row.lineage, [...(groups.get(row.lineage) ?? []), row]);
  }
  return [...groups.values()].map((group) => ({
    base: group[0].base,
    grants: groupGrants(group),
    refs: group.map(({ id, key, seq }) => ({ id, key, seq })),
    version: draftsVersion(group),
  }));
}

/** Where a group's send stopped with no answer (offline, its time limit,
 * `too_fast`), by group id: its next send goes on from that piece, as the
 * room may hold the ones before (review of 43fae032a round 2, finding 4);
 * a room that dropped them answers `unavailable` (`sendGroup`). */
const resumeAt = new Map<
  string,
  { count: number; index: number; small: boolean }
>();

/** A group's name for the room (`x-capy-group`): the same for every send
 * of the same rows, from any tab, so a resend adds to the group the room
 * holds instead of beside it (round 2, finding 1). */
async function groupId(refs: DraftRef[]) {
  const rows = refs.map(({ id, key, seq }) => `${key}\n${id}\n${seq}`);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(rows.join('\n\n'))
  );
  return Array.from(new Uint8Array(digest).subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

/** POST one group to the collaboration service's `/drafts` (its WebSocket
 * URL's host) with the editor's token, merged in the drafts worker and sent
 * as its pieces of at most 2 MiB, in order, each paced under the user's
 * update allowance (Epo 2026-10-18). Pieces name their group, place and
 * count (`x-capy-group`): the room holds them until the last and admits the
 * whole or none of it, so a piece the service does not take stops the send
 * and every row stays. A send stopped with no answer goes on from its
 * piece at the next try (`resumeAt`), and starts over at once if the room
 * dropped the group meanwhile (`unavailable`); any other answer starts the
 * next send of the group over. A group sent whole that takes the room too
 * much memory decoded (answered `split`) goes again at once in smaller
 * pieces, once. */
async function sendGroup(
  token: RoomToken,
  group: { base?: string; grants: string[]; refs: DraftRef[]; version: number },
  split = false
): Promise<{ refs: DraftRef[]; sent: Sent }> {
  const id = await groupId(group.refs);
  const resume = resumeAt.get(id);
  resumeAt.delete(id);
  const small = split || (resume?.small ?? false);
  let pieces: Uint8Array<ArrayBuffer>[] | null;
  try {
    pieces = await call<Uint8Array<ArrayBuffer>[] | null>({
      op: 'merged',
      rows: group.refs,
      small,
    });
  } catch (error) {
    console.warn('Drafts cannot be merged:', error);
    return { refs: group.refs, sent: 'waits' };
  }
  if (!pieces) return { refs: group.refs, sent: 'retry' };
  let from = resume?.count === pieces.length ? resume.index : 0;
  for (let index = from; index < pieces.length; index += 1) {
    const place =
      pieces.length > 1 ? `${id},${index},${pieces.length}` : undefined;
    const sent = await sendPiece(token, group, pieces[index], place);
    if (sent === 'sent') continue;
    // A resumed send whose group the room dropped meanwhile (an allowance
    // refusal or its deadline drops it) starts over from its first piece,
    // once (review of 43fae032a round 3, finding 3).
    if (sent === 'unavailable' && from > 0) {
      from = 0;
      index = -1;
      continue;
    }
    if (sent === 'split')
      return small
        ? { refs: group.refs, sent: 'waits' }
        : sendGroup(token, group, true);
    if (sent === 'retry' && place !== undefined)
      resumeAt.set(id, { count: pieces.length, index, small });
    return { refs: group.refs, sent: sent === 'unavailable' ? 'later' : sent };
  }
  return { refs: group.refs, sent: 'sent' };
}

/** What a draft send waiting for the allowance holds the tab back with. */
const DRAFT_PACING = {};

/** A piece's answer: `unavailable` is `later` but for a resumed group, which
 * starts over, and `split` asks for smaller pieces (`sendGroup`). */
async function sendPiece(
  token: RoomToken,
  group: { base?: string; grants: string[]; version: number },
  body: Uint8Array<ArrayBuffer>,
  place: string | undefined
): Promise<Sent | 'split' | 'unavailable'> {
  // Over the service's cap (a struct that cannot be cut): never sendable as
  // it is, so the editor gets it.
  if (body.byteLength > MAX_UPDATE_BYTES) return 'waits';
  const wait = tabAllowance.reserve(body.byteLength);
  if (wait > 0) {
    setHeld(DRAFT_PACING, true);
    await new Promise((resolve) => setTimeout(resolve, wait));
    setHeld(DRAFT_PACING, false);
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${token.token}`,
    'content-type': 'application/octet-stream',
    'x-capy-protocol': String(CLIENT_PROTOCOL),
    'x-capy-room': token.room,
    // The stored version its oldest row was made at (in-place collection).
    'x-capy-version': String(group.version),
  };
  if (group.base !== undefined) headers['x-capy-base'] = group.base;
  // A piece of a group: `<id>,<index>,<count>`.
  if (place !== undefined) headers['x-capy-group'] = place;
  // The drafts' own client ids (Q288): a tab whose edits never reached the
  // room had them recorded for no one.
  if (group.grants.length) headers['x-capy-grants'] = group.grants.join(',');
  let response: Response;
  try {
    // A send that stalls (a captive portal, a half-open connection) fails
    // as a try; a slow one that keeps moving is never cut (`postDraft`).
    response = await postDraft(
      new URL('/drafts', token.url.replace(WEBSOCKET_SCHEME, 'http')),
      body,
      headers
    );
  } catch {
    return 'retry';
  }
  if (response.ok) return 'sent';
  const answer = (await response.json().catch(() => null)) as {
    class?: string;
  } | null;
  switch (answer?.class) {
    case 'limit':
    case 'malformed':
      return 'refused';
    // Typing into a block the room deleted, which only the editor's join
    // can show (Q237).
    case 'hidden':
      return 'hidden';
    case 'lineage':
    case 'too_large':
    case 'unassigned':
    case 'unheld':
      return 'waits';
    case 'late':
      return 'late';
    case 'outdated':
      return 'outdated';
    case 'too_fast':
      return 'retry';
    case 'busy':
      return 'busy';
    case 'split':
      return 'split';
    case 'unavailable':
      return 'unavailable';
    default:
      return 'later';
  }
}

// ws: and wss: become http: and https:.
const WEBSOCKET_SCHEME = /^ws/;

/** A deleted item's stored drafts the load sweep found (Q40): every key of
 * it (a quiz's keys document beside its content), offered once the sweep
 * ends. */
export interface DeletedDrafts {
  file: boolean;
  id: string;
  item: DeletedItem;
  keys: string[];
  /** The row ids each document held when they were offered: the toast's
   * Discard and Download act on those alone (Q40). */
  offered: Record<string, readonly string[]>;
}

interface SweepOptions {
  /** The page load's first sweep (the default): drafts of documents the
   * account lost go (once per page load, human/frontend/error-handling.md
   * 2026-10-04), drafts of deleted items are offered (`onDeleted`), and it
   * reads every document, settled or not. */
  cleanup?: boolean;
  /** False once the page signed in as someone else: the sweep stops. */
  current?: () => boolean;
  /** False while /me says files are view-only (Q853 A): no file's room is
   * asked for, and its drafts stay. */
  files?: boolean;
  /** The load sweep met a deleted item's drafts (Epo 2026-11-20, Q40, Q41):
   * called once per item after the sweep, and the drafts stay. */
  onDeleted?: (drafts: DeletedDrafts) => void;
}

/**
 * One document of a sweep: its drafts go when the account lost it (the load
 * sweep only), and stay when the item was deleted, for `deleted` (the load
 * sweep only) to offer; else, when `send`, each group of current rows goes
 * to its room, and rows go only after their receipt. A refused group is
 * marked refused, to open read-only as the editor's refusals do, when it
 * draws on its own; one that needs the room's state, and a group only the
 * editor can send, are marked `held`, never sent again: the editor's next
 * open applies a held group of an accepted session and shows any other
 * copy-only (`draftGroups`, Q360). A late group is marked `late`: the
 * editor's next open merges it. Resolves whether the rows are settled for
 * this page load.
 */
async function sweepDocument(
  key: string,
  api: SweepApi,
  send: boolean,
  { cleanup = true, current = () => true }: SweepOptions,
  deleted: (item: DeletedItem) => void
): Promise<boolean> {
  const target = documentOf(key);
  if (!target) return true;
  const { id, keys, kind } = target;
  // A quiz's keys go with the quiz, whose token settles it.
  let token: RoomToken;
  try {
    token = await roomToken(api, kind, id, false);
  } catch (error) {
    // Deleted, not lost: its drafts stay, offered once the load sweep ends.
    const item = deletedItemOf(error);
    if (item) {
      if (cleanup && current()) deleted(item);
      return true;
    }
    const missing = goneReason(error);
    // A failed lookup goes again at the next trigger; a lost document's
    // drafts wait for the load sweep, which deletes them (and reads every
    // document, settled or not).
    if (!missing) return false;
    if (!(cleanup && current())) return true;
    await dropLostDrafts(
      key,
      missing,
      editIncidentReporter(kind === 'material' ? 'material' : 'source_file', id)
    );
    return true;
  }
  // The MSW mock service has no HTTP endpoint: its drafts wait for the
  // editor, as before.
  if (!send || USE_MSW || token.access !== 'write') return true;
  if (keys)
    try {
      token = await roomToken(api, kind, id, true);
    } catch {
      return true;
    }
  const sent = await sendGroups(key, token, current);
  if (sent?.includes('busy')) busySweep = true;
  return sent !== null && !sent.includes('retry') && !sent.includes('busy');
}

// A sweep met a group answered `busy`: the sweep goes again BUSY_RETRY_MS
// after it ends (`sweepDrafts`).
let busySweep = false;
let busyTimer: ReturnType<typeof setTimeout> | undefined;

/** Sends a document's groups its room takes now (`only`: of these rows), as
 * `sweepDocument` says: sent rows go, a refused group or one only the editor
 * can send is marked. Resolves each group's answer, or null when stopped
 * (`current` false, or refused as outdated). */
async function sendGroups(
  key: string,
  token: RoomToken,
  current: () => boolean,
  only: (row: DraftInfo) => boolean = () => true,
  late = false,
  admitted?: Set<string>
): Promise<Sent[] | null> {
  const answers: Sent[] = [];
  const rows = await call<DraftInfo[]>({ key, op: 'rows' });
  for (const group of sendableGroups(rows.filter(only), token.room, late)) {
    if (!current()) return null;
    const { refs, sent } = await sendGroup(token, group);
    if (!current()) return null;
    if (sent === 'outdated') {
      outdated = true;
      markUpdateAvailable();
      return null;
    }
    answers.push(sent);
    // The user's slot is taken: every later group would be busy too, and
    // sending them would only upload their first pieces for nothing (round
    // 6, finding 1). The busy retry sends them all.
    if (sent === 'busy') break;
    if (sent === 'sent') {
      for (const ref of group.refs) admitted?.add(ref.id);
      await deleteDrafts(refs);
    } else if (sent === 'late')
      await markDrafts(
        key,
        refs.map((row) => row.id),
        'late'
      );
    else if (sent === 'refused' || sent === 'waits' || sent === 'hidden') {
      const ids = refs.map((row) => row.id);
      const draws =
        sent === 'refused' &&
        (await call<boolean | null>({ op: 'draws', rows: refs }));
      // One write, so a held row is never left unlabelled (review r2 N4).
      if (sent === 'hidden') await markDrafts(key, ids, 'held', 'hidden');
      else await markDrafts(key, ids, draws ? 'refused' : 'held');
    }
  }
  return answers;
}

/**
 * An opening editor's current rows (`draftGroups`, Epo 2026-10-24, Q326):
 * those of never-accepted sessions with a stored token go through the draft
 * send while the editor joins (`send`, Q319); the others are applied and
 * sync over the live channel (`apply`): accepted sessions', held ones that
 * need the room's document (Q360), and late ones, which the note editor
 * merges (no send takes them: the room answers them late).
 */
export function splitOpenDrafts(rows: EditDraft[]) {
  const send = rows.filter(
    (row) => !(row.accepted || row.held || row.late) && !!row.grants?.length
  );
  return { apply: rows.filter((row) => !send.includes(row)), send };
}

/** A late note editor's one try of the rows it took (`ids`, late ones
 * included) as ordinary drafts before any merge code loads (Epo 2026-10-27,
 * Q436): the room admits a group naming nothing it collected and answers
 * the others late (their rows marked so). Sent rows go. Resolves whether
 * every row of `ids` went in a group the room admitted (a row no group
 * took, held or refused, did not: Q451), or null when stopped or refused
 * as outdated. */
export async function sendLateDrafts(
  key: string,
  token: RoomToken,
  ids: ReadonlySet<string>,
  current: () => boolean
) {
  const admitted = new Set<string>();
  const answers = await sendGroups(
    key,
    token,
    current,
    (row) => ids.has(row.id),
    true,
    admitted
  );
  return answers && [...ids].every((id) => admitted.has(id));
}

/** How long an opening editor waits, view-only, for the draft send of its
 * never-accepted stored steps before it takes them itself and edits on with
 * nothing live (Epo 2026-10-24, Q327). */
export const DRAFT_SEND_WAIT_MS = 30_000;

/** The draft send's first retry, doubling each time up to its cap (Epo
 * 2026-10-24, Q328). */
const DRAFT_SEND_RETRY_MS = 30_000;
const DRAFT_SEND_RETRY_MAX_MS = 5 * 60_000;

/**
 * Sends a document's stored rows of never-accepted sessions through
 * `/drafts`, each group with its stored tokens, until the room takes or
 * holds them (Epo 2026-10-24, Q319, Q327, Q328): at once, again 30 s after
 * a failed try, doubling to 5 minutes, and at once when the browser comes
 * back online. A try reads the rows anew, so edits stored meanwhile go too,
 * and a try in flight is never doubled. `settled` resolves once every group
 * was stored or held (or the page was refused as outdated); `stop` ends the
 * tries.
 */
export function draftSender(key: string, token: () => Promise<RoomToken>) {
  let done = false;
  let stopped = false;
  let kept = false;
  let late = false;
  // Asked again during a try: the next one goes as it ends (Q360).
  let rerun = false;
  let flight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = DRAFT_SEND_RETRY_MS;
  // The last try's group found another of the user's unfinished.
  let busy = false;
  let settle = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const end = () => {
    clearTimeout(timer);
    globalThis.removeEventListener?.('online', online);
  };
  const attempt = () => {
    if (done || stopped) return;
    if (flight) {
      rerun = true;
      return;
    }
    rerun = false;
    clearTimeout(timer);
    flight = (async () => {
      let again = true;
      try {
        const room = await token();
        // A read token sends nothing (the editor turns read-only).
        const answers =
          room.access === 'write'
            ? await sendGroups(
                key,
                room,
                () => !stopped,
                (row) => !row.accepted
              )
            : [];
        kept ||= !!answers?.some(
          (sent) => sent === 'refused' || sent === 'waits' || sent === 'hidden'
        );
        late ||= !!answers?.includes('late');
        busy = !!answers?.includes('busy');
        // A late group settles the send at once: the editor's late merge
        // takes every row, so no hold applies one raw (review r4 N5).
        again =
          !stopped &&
          !outdated &&
          !late &&
          !!answers?.some(
            (sent) => sent === 'later' || sent === 'retry' || sent === 'busy'
          );
      } catch (error) {
        console.warn('Drafts cannot be sent:', error);
      }
      flight = null;
      if (stopped) return;
      if (again && rerun) {
        attempt();
        return;
      }
      if (again && busy) {
        timer = setTimeout(attempt, BUSY_RETRY_MS);
        return;
      }
      if (again) {
        timer = setTimeout(attempt, delay);
        delay = Math.min(delay * 2, DRAFT_SEND_RETRY_MAX_MS);
        return;
      }
      done = true;
      end();
      settle();
    })();
  };
  const online = () => attempt();
  globalThis.addEventListener?.('online', online);
  attempt();
  return {
    /** Whether every group was stored or held. */
    get done() {
      return done;
    },
    /** Whether a group was left for recovery (held or refused). */
    get kept() {
      return kept;
    },
    /** Whether a group was answered late (marked `late`): the editor takes
     * the late path for it in this session (Q406). */
    get late() {
      return late;
    },
    /** A try now, or as the one in flight ends: a reconnect while steps
     * are held (Q328, Q360). */
    now: attempt,
    get settled() {
      return settled;
    },
    stop() {
      stopped = true;
      end();
    },
  };
}

export type DraftSender = ReturnType<typeof draftSender>;

// Documents whose rows a sweep settled, by key, as the row ids it saw: they
// are skipped while those stay the same, for this page load.
const settledRows = new Map<string, string>();

/**
 * One sweep of an account's stored drafts. A document an editor has open
 * (its lock is held) is skipped. Without Web Locks nothing is sent, since a
 * sweep cannot tell which documents an editor holds; lost documents still
 * go. When another tab is sweeping, this one does nothing. Resolves the
 * materials whose drafts stay unsettled by it: deleted (410 `item_deleted`),
 * held by a page here or another tab's editor, or not answered; null when it
 * did not sweep (another tab, a sign-out, an outdated page).
 */
export async function sweepDrafts(
  actorId: string,
  api: SweepApi,
  options: SweepOptions = {}
): Promise<ReadonlySet<string> | null> {
  const {
    cleanup = true,
    current = () => true,
    files = true,
    onDeleted,
  } = options;
  const locks = webLocks();
  const sweep = async () => {
    busySweep = false;
    const documents = await call<Record<string, string[]>>({
      op: 'documents',
      prefix: `${actorId}:`,
    });
    // Deleted items whose drafts stay, one entry per item.
    const deleted = new Map<string, DeletedDrafts>();
    const kept = new Set<string>();
    const keep = (key: string) => {
      const target = documentOf(key);
      if (target?.kind === 'material') kept.add(target.id);
    };
    for (const [key, ids] of Object.entries(documents)) {
      if (!current() || outdated) return null;
      if (!files && documentOf(key)?.kind === 'file') continue;
      const seen = ids.join(' ');
      if (!cleanup && settledRows.get(key) === seen) continue;
      // An editor or a page here holds it (also without Web Locks).
      if (heldHere.has(documentLock(key))) {
        keep(key);
        continue;
      }
      const found = (item: DeletedItem) => {
        keep(key);
        const { id, kind } = documentOf(key)!;
        const entry = deleted.get(`${kind}:${id}`) ?? {
          file: kind === 'file',
          id,
          item,
          keys: [],
          offered: {},
        };
        entry.keys.push(key);
        entry.offered[key] = ids;
        deleted.set(`${kind}:${id}`, entry);
      };
      const settled = locks
        ? await locks.request(
            documentLock(key),
            { ifAvailable: true },
            async (lock) =>
              !!lock &&
              (await sweepDocument(key, api, true, { cleanup, current }, found))
          )
        : await sweepDocument(key, api, false, { cleanup, current }, found);
      if (settled) settledRows.set(key, seen);
      else keep(key);
    }
    if (!current()) return null;
    // A page here that began showing one meanwhile owns it now (Q39).
    for (const drafts of deleted.values())
      if (!drafts.keys.some((key) => heldHere.has(documentLock(key))))
        onDeleted?.(drafts);
    return kept;
  };
  // A group answered busy goes again BUSY_RETRY_MS later, silently, with
  // whatever else is unsettled then (one timer for every busy sweep).
  const swept = async (kept: ReadonlySet<string> | null) => {
    if (busySweep && current() && !outdated) {
      busySweep = false;
      clearTimeout(busyTimer);
      busyTimer = setTimeout(() => {
        if (!current() || outdated) return;
        void sweepDrafts(actorId, api, {
          cleanup: false,
          current,
          files,
        }).catch((error) => console.warn('Draft sweep failed:', error));
      }, BUSY_RETRY_MS);
    }
    return kept;
  };
  if (!locks) return sweep().then(swept);
  return locks
    .request(SWEEP_LOCK, { ifAvailable: true }, (lock) =>
      lock ? sweep() : null
    )
    .then(swept);
}

// The page load's sweep by account: what it kept (`sweepDrafts`), once it
// ends.
const loadSweeps = new Map<string, Promise<ReadonlySet<string> | null>>();

/** The materials the page load's draft sweep kept drafts of for `actorId`
 * (`sweepDrafts`), once it ends; null when it did not sweep or none started.
 * The device-copy sweep keeps those copies alone. */
export function loadSweepKept(
  actorId: string
): Promise<ReadonlySet<string> | null> {
  return loadSweeps.get(actorId) ?? Promise.resolve(null);
}

let sweeping: {
  actorId: string;
  api: SweepApi;
  files: boolean;
  onDeleted: (drafts: DeletedDrafts) => void;
} | null = null;

/**
 * Sweeps the signed-in account's stored drafts from any open page (Epo
 * 2026-10-13): once when the page is idle (the load sweep, which also
 * deletes drafts of documents the account lost and hands `onDeleted` those
 * of deleted items, Q40), when the browser comes back online and when the
 * tab becomes visible. A successful send is silent. The drafts worker starts
 * now, while the page is online: one that cannot load fails every request
 * for the page load. `files` is /me's filesEditable (`SweepOptions`).
 */
export function startDraftSweeps(
  actorId: string,
  api: SweepApi,
  onDeleted: (drafts: DeletedDrafts) => void,
  files: boolean
) {
  if (sweeping?.actorId === actorId) {
    sweeping.files = files;
    return;
  }
  const first = !sweeping;
  sweeping = { actorId, api, files, onDeleted };
  let loaded = (_kept: ReadonlySet<string> | null) => {};
  loadSweeps.set(
    actorId,
    new Promise((resolve) => {
      loaded = resolve;
    })
  );
  if (first)
    try {
      draftWorker();
    } catch (error) {
      console.warn('Draft storage failed:', error);
    }
  const run = (cleanup: boolean) => {
    const target = sweeping;
    if (!target || outdated) {
      if (cleanup) loaded(null);
      return;
    }
    const swept = sweepDrafts(target.actorId, target.api, {
      cleanup,
      current: () => sweeping === target,
      files: target.files,
      onDeleted: target.onDeleted,
    }).catch((error) => {
      console.warn('Draft sweep failed:', error);
      return null;
    });
    if (cleanup) void swept.then(loaded);
  };
  if (typeof requestIdleCallback === 'function')
    requestIdleCallback(() => run(true));
  else setTimeout(() => run(true), 0);
  if (!first) return;
  window.addEventListener('online', () => run(false));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') run(false);
  });
}
