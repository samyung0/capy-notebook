import { isDeepStrictEqual } from 'node:util';
import 'fake-indexeddb/auto';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import * as Y from 'yjs';
import { ApiError } from '@/api/client';
import { resetAllowance } from '@/features/collaboration/allowance';
import { CLIENT_PROTOCOL } from '@/features/collaboration/protocol';
import type { DraftMessage, DraftReply } from './draftStore';

// A draft group's id, and its first piece's place (`X-Capy-Group`).
const GROUP_ID = /^[\w-]{1,64}$/;
const FIRST_PIECE = /,0,\d+$/;

// The drafts worker, run in this process: messages are copied as
// postMessage copies them, and each worker loads its own store module (a
// fresh one after vi.resetModules, like a new page).
class InProcessWorker {
  static started: InProcessWorker[] = [];
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: { data: DraftReply }) => void) | null = null;
  store = import('./draftStore');
  terminated = false;
  // The documents this worker was asked about.
  keys = new Set<string>();
  constructor() {
    InProcessWorker.started.push(this);
  }
  postMessage(message: DraftMessage) {
    const copy = structuredClone(message);
    if ('key' in copy) this.keys.add(copy.key);
    if (copy.op === 'append') this.keys.add(copy.row.key);
    void this.store.then(({ handleDraftMessage }) =>
      handleDraftMessage(copy, (answer) => {
        if (!this.terminated)
          this.onmessage?.({ data: structuredClone(answer) });
      })
    );
  }
  terminate() {
    this.terminated = true;
  }
}
vi.stubGlobal('Worker', InProcessWorker);

// The device copies of source files (sourceCache.ts), oldest first: a draft
// write the quota refuses deletes them one at a time.
const copies = vi.hoisted(() => ({
  evicted: [] as string[],
  kept: [] as string[],
}));
vi.mock('./sourceCache', () => ({
  evictOldestSource: async () => {
    const oldest = copies.kept.shift();
    if (oldest) copies.evicted.push(oldest);
    return oldest !== undefined;
  },
}));

// Draft pieces go by fetch here, so the `/drafts` stub below answers them
// (`postDraft` sends by XHR, which Node lacks).
vi.mock('./draftUpload', () => ({
  postDraft: (
    url: URL,
    body: Uint8Array<ArrayBuffer>,
    headers: Record<string, string>
  ) => fetch(url, { body, headers, method: 'POST' }),
}));

// The sweep reports what it drops (edit_incidents) through the API client.
const post = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/api/client', async (load) => ({
  ...(await load<typeof import('@/api/client')>()),
  api: { post },
}));
// Those reports load their schema with the first one (Q908): loaded here once,
// so its first transform cannot outlast vi.waitFor.
await import('@/api/gen/validators');

import {
  applyDrafts,
  BUSY_RETRY_MS,
  DRAFT_EXPIRY_MS,
  deleteAccountDrafts,
  deleteDocumentDrafts,
  deleteDrafts,
  deletedDocument,
  deleteShownDrafts,
  deleteUnheldDrafts,
  draftBytes,
  draftGroups,
  draftSender,
  dropExpiredGroup,
  dropLostDrafts,
  type EditDraft,
  heldDraftSessions,
  holdDraftDocument,
  markDraftsReported,
  openRecoveryGroup,
  putDrafts,
  readDraftBase,
  readDrafts,
  recordDrafts,
  recoveryDocument,
  reportRecoveryGroup,
  sameSourceLineage,
  sendLateDrafts,
  splitOpenDrafts,
  sweepDrafts,
} from './editDrafts';

const ROOM = 'material:mat_1:schema:1';
const REMOTE = Symbol('room');

/** A room token offering `clientId` (`tag` tells two apart); only its
 * payload is read in the browser. */
function grant(clientId: number, tag = '') {
  return `h.${btoa(JSON.stringify({ clientId, tag }))}.s`;
}

/** A room and one client synced to it, as the provider leaves them. */
function syncedClient(text: string) {
  const room = new Y.Doc();
  room.getText('content').insert(0, text);
  const client = new Y.Doc();
  Y.applyUpdate(client, Y.encodeStateAsUpdate(room), REMOTE);
  return { client, room };
}

function draft(id: string, overrides: Partial<EditDraft> = {}): EditDraft {
  return {
    data: new Uint8Array(),
    id,
    key: 'u_1:material:mat_1',
    kind: 'update',
    lineage: ROOM,
    savedAt: Date.now(),
    seq: 1,
    session: id,
    ...overrides,
  };
}

describe('the draft store', () => {
  it('deletes exactly the rows a receipt covered, and a lost document whole', async () => {
    const key = 'u_1:material:exact';
    await putDrafts([draft('a', { key }), draft('b', { key, seq: 3 })]);
    // Another tab rewrote `b` since: its newer row stays.
    await deleteDrafts([
      { id: 'a', key, seq: 1 },
      { id: 'b', key, seq: 2 },
    ]);
    expect((await readDrafts(key)).map((row) => row.id)).toEqual(['b']);
    await deleteDocumentDrafts(key);
    expect(await readDrafts(key)).toEqual([]);
  });

  // Q315 (privacy): the browser where an account's deletion is confirmed
  // deletes that account's drafts, every document of it, and another
  // account's stay. Fails if a document of the account is left.
  it('deletes every draft of an account whose deletion was confirmed, and only its own', async () => {
    await putDrafts([
      draft('a', { key: 'u_gone:material:m1' }),
      draft('b', { key: 'u_gone:file:f1' }),
      draft('c', { key: 'u_kept:material:m1' }),
    ]);
    await deleteAccountDrafts('u_gone');
    expect(await readDrafts('u_gone:material:m1')).toEqual([]);
    expect(await readDrafts('u_gone:file:f1')).toEqual([]);
    expect(
      (await readDrafts('u_kept:material:m1')).map((row) => row.id)
    ).toEqual(['c']);
  });

  it('keeps a source base once, until its last row goes', async () => {
    const key = 'u_1:file:base';
    const bytes = new Uint8Array([1, 2, 3]);
    await putDrafts(
      [draft('a', { base: 'sha', key }), draft('b', { base: 'sha', key })],
      bytes
    );
    await deleteDrafts([{ id: 'a', key, seq: 1 }]);
    expect(await readDraftBase(key, 'sha')).toEqual(bytes);
    await deleteDrafts([{ id: 'b', key, seq: 1 }]);
    expect(await readDraftBase(key, 'sha')).toBeUndefined();
  });

  it('sweeps the documents an account no longer has', async () => {
    await putDrafts([
      draft('kept', { key: 'u_sweep:material:kept' }),
      draft('gone', { data: new Uint8Array(5), key: 'u_sweep:file:gone' }),
      draft('other', { key: 'u_other:file:gone' }),
    ]);
    const checked: string[] = [];
    post.mockClear();
    // Each document's token, as its editor asks for it; a viewer's is read.
    await sweepDrafts('u_sweep', {
      post: async (path) => {
        checked.push(path);
        if (path.includes('gone')) throw new ApiError(404, 'Not Found');
        return { access: 'read', room: ROOM, token: 't', url: 'ws://c' };
      },
    });
    expect(checked.sort()).toEqual([
      '/files/gone/collaboration-token',
      '/materials/kept/collaboration-token',
    ]);
    expect(await readDrafts('u_sweep:file:gone')).toEqual([]);
    // Rows deleted after a 404 are a discard the browser alone sees.
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledExactlyOnceWith('/edit-incidents', {
        fileId: 'gone',
        fileKind: 'source_file',
        kind: 'discard_unsaved',
        reason: 'not_found',
        sizeBytes: 5,
      })
    );
    expect(await readDrafts('u_sweep:material:kept')).toHaveLength(1);
    // Another account's rows are never checked.
    expect(await readDrafts('u_other:file:gone')).toHaveLength(1);
  });

  it("asks for no file's room while files are view-only, and keeps its drafts (Q853 A)", async () => {
    await putDrafts([
      draft('note', { key: 'u_view:material:note' }),
      draft('doc', { key: 'u_view:file:doc' }),
    ]);
    const checked: string[] = [];
    await sweepDrafts(
      'u_view',
      {
        post: async (path) => {
          checked.push(path);
          return { access: 'read', room: ROOM, token: 't', url: 'ws://c' };
        },
      },
      { files: false }
    );
    expect(checked).toEqual(['/materials/note/collaboration-token']);
    expect(await readDrafts('u_view:file:doc')).toHaveLength(1);
  });

  // Q39-Q41: a deleted item's drafts stay for its toast, a lost one's go
  // silently (counted), and one the server could not answer waits.
  it("offers a deleted item's drafts and keeps them, drops a lost one's, and leaves an unanswered one", async () => {
    await putDrafts([
      draft('trashed', { key: 'u_gone:material:trashed' }),
      draft('trashed-keys', { key: 'u_gone:material:trashed:keys' }),
      draft('lost', { data: new Uint8Array(3), key: 'u_gone:material:lost' }),
      draft('away', { key: 'u_gone:file:away' }),
    ]);
    post.mockClear();
    const onDeleted = vi.fn();
    const kept = await sweepDrafts(
      'u_gone',
      {
        post: async (path) => {
          if (path.includes('trashed'))
            throw new ApiError(410, 'Gone', undefined, {
              code: 'item_deleted',
              kind: 'quiz',
              name: 'Cell quiz',
            });
          if (path.includes('lost')) throw new ApiError(404, 'Not Found');
          throw new TypeError('Failed to fetch');
        },
      },
      { onDeleted }
    );
    // One offer for the quiz, naming both its documents.
    expect(onDeleted).toHaveBeenCalledOnce();
    expect(onDeleted.mock.calls[0][0]).toMatchObject({
      file: false,
      id: 'trashed',
      item: { kind: 'quiz', name: 'Cell quiz' },
    });
    expect(onDeleted.mock.calls[0][0].keys.sort()).toEqual([
      'u_gone:material:trashed',
      'u_gone:material:trashed:keys',
    ]);
    expect(await readDrafts('u_gone:material:trashed')).toHaveLength(1);
    expect(await readDrafts('u_gone:material:trashed:keys')).toHaveLength(1);
    expect(await readDrafts('u_gone:material:lost')).toEqual([]);
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledExactlyOnceWith('/edit-incidents', {
        fileId: 'lost',
        fileKind: 'material',
        kind: 'discard_unsaved',
        reason: 'not_found',
        sizeBytes: 3,
      })
    );
    expect(await readDrafts('u_gone:file:away')).toHaveLength(1);
    // The device-copy sweep keeps the deleted quiz's copy alone (review
    // 2026-11-20 (3)).
    expect(kept).toEqual(new Set(['trashed']));
  });

  // Q39 (review 2026-11-20): a page showing a deleted item holds its
  // documents, their one owner: the load sweep neither offers nor deletes
  // them meanwhile.
  it('leaves a deleted item a page here shows to that page', async () => {
    const key = 'u_held:material:shown';
    await putDrafts([draft('shown', { key })]);
    const release = holdDraftDocument(key);
    const onDeleted = vi.fn();
    const kept = await sweepDrafts(
      'u_held',
      {
        post: async () => {
          throw new ApiError(410, 'Gone', undefined, {
            code: 'item_deleted',
            kind: 'note',
            name: 'Cell notes',
          });
        },
      },
      { onDeleted }
    );
    release();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(await readDrafts(key)).toHaveLength(1);
    // Its copy is that page's to decide.
    expect(kept).toEqual(new Set(['shown']));
  });

  // Review 2026-11-20: Discard and Download delete only the rows what they
  // showed or drew holds; another tab's edits and an unreviewed piece stay
  // for the next page load's offer.
  it('deletes only the rows a shown document holds', async () => {
    const key = 'u_1:material:shown';
    const { client } = syncedClient('Mitosis');
    client.getText('content').insert(7, ' splits');
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(client));
    other.getText('content').insert(0, 'Another tab: ');
    const mine = draft('mine', {
      data: Y.encodeStateAsUpdate(client),
      key,
      kind: 'state',
    });
    const theirs = draft('theirs', {
      data: Y.encodeStateAsUpdate(other, Y.encodeStateVector(client)),
      key,
      savedAt: 1,
    });
    const piece = draft('piece', { key, kind: 'piece' });
    await putDrafts([mine, theirs, piece]);
    const drawn = deletedDocument(await readDrafts(key));
    expect(drawn?.doc.getText('content').toString()).toBe(
      'Another tab: Mitosis splits'
    );
    // Shown without the other tab's edit: only its own row goes.
    const shown = new Y.Doc();
    Y.applyUpdate(shown, Y.encodeStateAsUpdate(client));
    expect(await deleteShownDrafts(key, { doc: shown })).toBeGreaterThan(0);
    expect((await readDrafts(key)).map((row) => row.id).sort()).toEqual([
      'piece',
      'theirs',
    ]);
    await deleteShownDrafts(key, { rows: [piece] });
    expect((await readDrafts(key)).map((row) => row.id)).toEqual(['theirs']);
  });

  // Review 2026-11-20 (2): a deleted item's toast acts on the rows it
  // offered alone: the item restored and opened again in this tab, its
  // session's rows stay, and a document an editor holds is left whole.
  it("deletes a toast's offered rows alone, and nothing of a document an editor holds", async () => {
    const key = 'u_1:material:restored';
    await putDrafts([draft('offered', { key }), draft('since', { key })]);
    const ids = async () => (await readDrafts(key)).map((row) => row.id);
    const release = holdDraftDocument(key);
    expect(await deleteUnheldDrafts(key, () => true)).toBeNull();
    release();
    expect((await ids()).sort()).toEqual(['offered', 'since']);
    expect(
      await deleteUnheldDrafts(key, (row) => row.id === 'offered')
    ).not.toBeNull();
    expect(await ids()).toEqual(['since']);
  });

  // Review 2026-11-20 (2): a board's hidden edits (Q33) copy its early board
  // with what still showed deleted. Drawn with the session's rows, they would
  // delete that from the drawing, and its Download would then delete them,
  // the only copy. They are a group of their own, offered next.
  it("draws a board's hidden edits apart from its session's, and deletes only the group drawn", async () => {
    const key = 'u_1:material:board';
    const early = new Y.Doc();
    const blocks = early.getMap<string>('blocks');
    blocks.set('kept', 'Shown on the board');
    blocks.set('hidden', 'Hidden by the room');
    const hiddenCopy = new Y.Doc();
    Y.applyUpdate(hiddenCopy, Y.encodeStateAsUpdate(early));
    hiddenCopy.getMap('blocks').delete('kept');
    const hidden = draft('s1:hidden', {
      data: Y.encodeStateAsUpdate(hiddenCopy),
      hidden: true,
      key,
      kind: 'state',
      refused: true,
      savedAt: 1,
    });
    early.getMap<string>('blocks').set('later', 'Drawn after the join');
    const session = draft('s2:state', {
      data: Y.encodeStateAsUpdate(early),
      key,
      kind: 'state',
      savedAt: 2,
    });
    await putDrafts([hidden, session]);

    const drawn = deletedDocument(await readDrafts(key));
    expect(drawn?.doc.getMap('blocks').toJSON()).toEqual({
      hidden: 'Hidden by the room',
      kept: 'Shown on the board',
      later: 'Drawn after the join',
    });
    expect(drawn?.rows.map((row) => row.id)).toEqual(['s2:state']);
    if (drawn) await deleteShownDrafts(key, drawn);
    // The hidden edits stay, the next offer's drawing.
    const next = deletedDocument(await readDrafts(key));
    expect(next?.rows.map((row) => row.id)).toEqual(['s1:hidden']);
    expect(next?.doc.getMap('blocks').toJSON()).toEqual({
      hidden: 'Hidden by the room',
    });
  });

  // Review 2026-11-20 (3): a crashed online session's updates on the room's
  // state stay pending in the drawing; its Discard or Download deletes only
  // the rows it drew, and the pending ones stay for the next offer, whose
  // Download fails on them and whose Discard deletes them.
  it('deletes only the rows a deleted drawing holds, keeping pending updates', async () => {
    const key = 'u_1:material:pending';
    const older = new Y.Doc();
    older.getText('content').insert(0, 'Stored whole');
    const state = draft('s1:state', {
      data: Y.encodeStateAsUpdate(older),
      key,
      kind: 'state',
      savedAt: 1,
    });
    const { client } = syncedClient('Room text');
    const before = Y.encodeStateVector(client);
    client.getText('content').insert(9, ' typed online');
    const pending = draft('s1:2', {
      data: Y.encodeStateAsUpdate(client, before),
      key,
      savedAt: 2,
    });
    await putDrafts([state, pending]);

    const drawn = deletedDocument(await readDrafts(key));
    expect(drawn?.doc.getText('content').toString()).toBe('Stored whole');
    expect(drawn?.rows.map((row) => row.id)).toEqual(['s1:state']);
    if (drawn) await deleteShownDrafts(key, drawn);
    const left = await readDrafts(key);
    expect(left.map((row) => row.id)).toEqual(['s1:2']);
    expect(deletedDocument(left)).toBeNull();
  });

  it('keeps a recovery group whose base read failed, and drops one nothing can draw', async () => {
    const key = 'u_1:file:base';
    const base = new Uint8Array([1, 2, 3]);
    const lineage = 'source:f_1:epoch:1@sha_1';
    const { client } = syncedClient('kept in recovery');
    const state = Y.encodeStateAsUpdate(client);
    await putDrafts(
      [
        draft('based', {
          base: 'sha_1',
          data: state,
          key,
          kind: 'state',
          lineage,
        }),
      ],
      base
    );
    const group = await readDrafts(key);
    const report = vi.fn();
    // The read fails (a storage hiccup) while a delete would succeed: the
    // group stays for the next open, and the failure is reported once.
    const get = vi
      .spyOn(IDBObjectStore.prototype, 'get')
      .mockImplementation(() => {
        throw new DOMException('busy', 'UnknownError');
      });
    expect(await openRecoveryGroup(group, report, {})).toBe('kept');
    expect(await openRecoveryGroup(group, report, {})).toBe('kept');
    get.mockRestore();
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'draft_storage_failed',
      'write',
      state.length
    );
    expect(await readDrafts(key)).toHaveLength(1);
    const opened = await openRecoveryGroup(group, report, {});
    expect(opened).toMatchObject({ base });
    expect(
      typeof opened === 'object' && opened.doc.getText('content').toString()
    ).toBe('kept in recovery');
    // A base this device never stored: the group is dropped and reported.
    report.mockClear();
    const gone = draft('gone', { base: 'sha_gone', key, lineage });
    await putDrafts([gone]);
    expect(await openRecoveryGroup([gone], report, {})).toBe('dropped');
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'draft_unrestorable',
      'base_missing',
      0
    );
    // Updates without the whole state they grew from (a tab closed online,
    // then the file moved on): the base is there, the document is not.
    report.mockClear();
    let typed: Uint8Array = new Uint8Array();
    client.on('update', (update: Uint8Array) => {
      typed = update;
    });
    client.getText('content').insert(0, 'typed ');
    const orphan = draft('orphan', {
      base: 'sha_1',
      data: typed,
      key,
      lineage: 'source:f_1:epoch:0@sha_1',
    });
    await putDrafts([orphan]);
    expect(await openRecoveryGroup([orphan], report, {})).toBe('dropped');
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'draft_unrestorable',
      'base_missing',
      typed.length
    );
    expect((await readDrafts(key)).map((row) => row.id)).toEqual(['based']);
  });

  it('counts only the lost rows another report does not have', async () => {
    const key = 'u_1:file:counted';
    await putDrafts([
      draft('same', { data: new Uint8Array(4), key, lineage: 'room:1' }),
      draft('other', { data: new Uint8Array(6), key, lineage: 'room:0' }),
    ]);
    const report = vi.fn();
    await dropLostDrafts(
      key,
      'forbidden',
      report,
      (row) => row.lineage !== 'room:1'
    );
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'discard_unsaved',
      'forbidden',
      6
    );
    expect(await readDrafts(key)).toEqual([]);
  });

  it('reports lost drafts with their bytes, and nothing when there were none', async () => {
    const key = 'u_1:file:lost';
    await putDrafts([
      draft('lost_a', { data: new Uint8Array(3), key }),
      draft('lost_b', { data: new Uint8Array(4), key }),
    ]);
    const report = vi.fn();
    await dropLostDrafts(key, 'forbidden', report);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'discard_unsaved',
      'forbidden',
      7
    );
    expect(await readDrafts(key)).toEqual([]);
    await dropLostDrafts(key, 'forbidden', report);
    expect(report).toHaveBeenCalledOnce();
  });

  it('reports a group of another lineage once, whatever reopens it', async () => {
    const key = 'u_1:material:moved';
    const lineage = 'material:mat_1:schema:0';
    await putDrafts([
      draft('moved_1', { data: new Uint8Array(2), key, lineage }),
      draft('moved_2', { data: new Uint8Array(3), key, lineage }),
    ]);
    const report = vi.fn();
    const group = () =>
      readDrafts(key).then(
        async (rows) => (await draftGroups(rows, ROOM)).recovery
      );
    reportRecoveryGroup(await group(), report, false);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'other_epoch_draft',
      'reopen',
      5
    );
    // The mark is stored with the rows: a later page load (a fresh group
    // under another first id) reports nothing.
    const reopened = await group();
    expect(reopened.every((row) => row.reported)).toBe(true);
    reportRecoveryGroup(
      reopened.map((row) => ({ ...row, id: `${row.id}:next-load` })),
      report,
      false
    );
    expect(report).toHaveBeenCalledOnce();
    // A refused group was recorded by the service.
    const refused = draft('refused', { key, lineage: ROOM, refused: true });
    reportRecoveryGroup([refused], report, true);
    expect(report).toHaveBeenCalledOnce();
    // Held rows shown copy-only beside it were never sent (Q360).
    const held = draft('held', {
      data: new Uint8Array(4),
      held: true,
      key,
      lineage: ROOM,
    });
    reportRecoveryGroup([refused, held], report, true);
    expect(report).toHaveBeenLastCalledWith('other_epoch_draft', 'held', 4);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('fails a request whose database open is blocked instead of waiting for it', async () => {
    await new Promise((resolve) => {
      indexedDB.deleteDatabase('capy-edit-drafts').onsuccess = resolve;
    });
    // A tab of an older build holds version 1 open and ignores the upgrade.
    const old = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('capy-edit-drafts', 1);
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    old.onversionchange = () => undefined;
    vi.resetModules();
    const fresh = await import('./editDrafts');
    await expect(fresh.readDrafts('u_blocked:material:m')).rejects.toThrow();
    // Every request meanwhile fails at once, behind the same open.
    await expect(fresh.readDrafts('u_blocked:material:m')).rejects.toThrow();
    // Once it lets go, the waiting open goes through and requests work.
    old.close();
    await vi.waitFor(async () =>
      expect(await fresh.readDrafts('u_blocked:material:m')).toEqual([])
    );
  });

  it('upgrades a version 1 database, keeping its drafts', async () => {
    await new Promise((resolve) => {
      indexedDB.deleteDatabase('capy-edit-drafts').onsuccess = resolve;
    });
    // As an earlier build created it: no `meta` store.
    await new Promise<void>((resolve, reject) => {
      const opening = indexedDB.open('capy-edit-drafts', 1);
      opening.onupgradeneeded = () => {
        const drafts = opening.result.createObjectStore('drafts', {
          keyPath: 'id',
        });
        drafts.createIndex('key', 'key');
        drafts.createIndex('base', ['key', 'base']);
        opening.result.createObjectStore('bases');
        drafts.put(draft('kept', { key: 'u_v1:material:m' }));
      };
      opening.onsuccess = () => {
        opening.result.close();
        resolve();
      };
      opening.onerror = () => reject(opening.error);
    });
    vi.resetModules();
    const fresh = await import('./editDrafts');
    expect(
      (await fresh.readDrafts('u_v1:material:m')).map((row) => row.id)
    ).toEqual(['kept']);
  });

  it('copies the old source drafts over once for good and deletes their database', async () => {
    const state = new Uint8Array([7]);
    const base = new Uint8Array([9]);
    // As an old tab writes it (and may recreate it after the copy).
    const writeOld = (id: string) =>
      new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open('capy-source-drafts', 3);
        opening.onupgradeneeded = () => {
          const database = opening.result;
          database.createObjectStore('sessionDrafts', { keyPath: 'id' });
          database.createObjectStore('bases');
        };
        opening.onsuccess = () => {
          const database = opening.result;
          const transaction = database.transaction(
            ['sessionDrafts', 'bases'],
            'readwrite'
          );
          transaction.objectStore('sessionDrafts').put({
            baseSourceSHA256: 'sha',
            epoch: 4,
            fileId: 'u_old:f_old',
            id,
            refused: true,
            state,
            version: 'v',
          });
          transaction.objectStore('bases').put(base, ['u_old:f_old', 'sha']);
          transaction.oncomplete = () => {
            database.close();
            resolve();
          };
          transaction.onerror = () => reject(transaction.error);
        };
      });
    const reload = async () => {
      vi.resetModules();
      return import('./editDrafts');
    };
    // A browser that never ran the new store (no marker yet).
    await new Promise((resolve) => {
      indexedDB.deleteDatabase('capy-edit-drafts').onsuccess = resolve;
    });
    await writeOld('old-session');
    let fresh = await reload();
    const [row] = await fresh.readDrafts('u_old:file:f_old');
    expect(row).toMatchObject({
      base: 'sha',
      data: state,
      kind: 'state',
      lineage: 'source:f_old:epoch:4@sha',
      refused: true,
    });
    expect(await fresh.readDraftBase('u_old:file:f_old', 'sha')).toEqual(base);
    await expect
      .poll(async () =>
        (await indexedDB.databases()).map((entry) => entry.name)
      )
      .not.toContain('capy-source-drafts');
    // An old tab recreates it later: never copied again.
    await writeOld('later-session');
    fresh = await reload();
    expect(
      (await fresh.readDrafts('u_old:file:f_old')).map((entry) => entry.session)
    ).toEqual(['old-session']);
  });
});

describe('a draft write the storage quota refuses', () => {
  /** The quota refuses draft rows while more than `room` copies are kept. */
  function quotaWhileKept(room: number) {
    const put = IDBObjectStore.prototype.put;
    return vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(function (this: IDBObjectStore, ...args) {
        if (this.name === 'drafts' && copies.kept.length > room)
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        return put.apply(this, args);
      });
  }

  it('deletes device copies oldest first, one at a time, until the draft lands', async () => {
    copies.kept = ['oldest', 'middle', 'newest'];
    copies.evicted = [];
    const spy = quotaWhileKept(1);
    try {
      const key = 'u_1:material:quota';
      await putDrafts([draft('q', { key })]);
      expect(copies.evicted).toEqual(['oldest', 'middle']);
      expect(copies.kept).toEqual(['newest']);
      expect((await readDrafts(key)).map((row) => row.id)).toEqual(['q']);
    } finally {
      spy.mockRestore();
    }
  });

  it('fails as before once no copy is left, and deletes none for another failure', async () => {
    copies.kept = ['only'];
    copies.evicted = [];
    const spy = quotaWhileKept(-1);
    try {
      await expect(
        putDrafts([draft('q', { key: 'u_1:material:full' })])
      ).rejects.toMatchObject({ name: 'QuotaExceededError' });
      expect(copies.evicted).toEqual(['only']);
      copies.kept = ['kept'];
      spy.mockImplementation(() => {
        throw new DOMException('Broken', 'UnknownError');
      });
      await expect(
        putDrafts([draft('r', { key: 'u_1:material:broken' })])
      ).rejects.toMatchObject({ name: 'UnknownError' });
      expect(copies.kept).toEqual(['kept']);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the drafts worker failing', () => {
  it('tells sessions their writes were lost and starts a new worker after one that ran', async () => {
    const key = 'u_1:material:worker-error';
    const onStorage = vi.fn();
    const report = vi.fn();
    const { client } = noteRecorder(key, 'a', { onStorage, report });
    await readDrafts(key);
    const running = InProcessWorker.started.find((started) =>
      started.keys.has(key)
    )!;
    client.getText('content').insert(1, 'b');
    // An exception inside the worker after appends were posted.
    running.onerror?.(new Event('error'));
    expect(onStorage).toHaveBeenLastCalledWith(false);
    expect(report).toHaveBeenCalledWith(
      'draft_storage_failed',
      'write',
      expect.any(Number)
    );
    expect(running.terminated).toBe(true);
    // A new worker takes the next request, and the retried whole document
    // holds what the lost appends held.
    await vi.waitFor(async () => {
      const rows = await readDrafts(key);
      expect(rows.some((row) => row.kind === 'state')).toBe(true);
    });
    expect(
      InProcessWorker.started.filter((started) => started.keys.has(key))
    ).toHaveLength(2);
    expect(onStorage).toHaveBeenLastCalledWith(true);
  });

  it('fails every request at once, without starting again, when the worker never started', async () => {
    let starts = 0;
    vi.stubGlobal(
      'Worker',
      class {
        onerror: ((event: Event) => void) | null = null;
        constructor() {
          starts++;
          queueMicrotask(() => this.onerror?.(new Event('error')));
        }
        postMessage() {}
        terminate() {}
      }
    );
    try {
      vi.resetModules();
      const fresh = await import('./editDrafts');
      await expect(
        fresh.readDrafts('u_1:material:no-worker')
      ).rejects.toThrow();
      await expect(
        fresh.readDrafts('u_1:material:no-worker')
      ).rejects.toThrow();
      expect(starts).toBe(1);
    } finally {
      vi.stubGlobal('Worker', InProcessWorker);
    }
  });
});

describe('lineage', () => {
  it('merges only the current lineage and shows one other group, refused rows first', async () => {
    const rows = [
      draft('old-1', { lineage: 'material:mat_1:schema:1' }),
      draft('refused', { refused: true }),
      draft('old-2', { lineage: 'material:mat_1:schema:1' }),
      draft('live', { accepted: true, lineage: 'material:mat_1:schema:2' }),
    ];
    const opened = await draftGroups(rows, 'material:mat_1:schema:2');
    expect(opened.current.map((row) => row.id)).toEqual(['live']);
    expect(opened.recovery.map((row) => row.id)).toEqual(['old-1', 'old-2']);
    // Once that group is gone, the refused row opens in recovery too: it is
    // never current even in its own lineage.
    const later = await draftGroups(
      rows.filter((row) => !opened.recovery.includes(row)),
      ROOM
    );
    expect(later.current.map((row) => row.id)).toEqual([]);
    expect(later.recovery.map((row) => row.id)).toEqual(['refused']);
  });

  it('keeps same-epoch text drafts current across published base hashes', async () => {
    const text = sameSourceLineage('text');
    const rows = [
      draft('old-hash', { accepted: true, lineage: 'source:t:epoch:2@old' }),
      draft('older-epoch', { lineage: 'source:t:epoch:1@old' }),
    ];
    const opened = await draftGroups(rows, 'source:t:epoch:2@new', text);
    expect(opened.current.map((row) => row.id)).toEqual(['old-hash']);
    expect(opened.recovery.map((row) => row.id)).toEqual(['older-epoch']);
    // Office compares the base too.
    expect(
      (
        await draftGroups(
          rows,
          'source:t:epoch:2@new',
          sameSourceLineage('docx')
        )
      ).recovery.map((row) => row.id)
    ).toEqual(['old-hash']);
  });

  // Late merge M5 (Epo 2026-10-24), by session (review r1 L4): a session's
  // rows expire 7 days after its last edit and open once copy-only, never as
  // current rows, while another session's newer rows in the lineage stay
  // current. Fails if the expiry groups a lineage or ignores old rows.
  it('opens a session whose last edit is over 7 days old as an expired group', async () => {
    const now = Date.now();
    const old = now - DRAFT_EXPIRY_MS - 1;
    const rows = [
      draft('dead:1', { accepted: true, savedAt: old - 5, session: 'dead' }),
      draft('live:1', { accepted: true, savedAt: now - 1000, session: 'live' }),
      draft('dead:2', { accepted: true, savedAt: old, session: 'dead' }),
    ];
    const opened = await draftGroups(rows, ROOM, undefined, now);
    expect(opened).toMatchObject({ expired: true, refused: false });
    expect(opened.current.map((row) => row.id)).toEqual(['live:1']);
    expect(opened.recovery.map((row) => row.id)).toEqual(['dead:1', 'dead:2']);
    // One recent edit keeps its session's rows current.
    const recent = draft('dead:3', {
      accepted: true,
      savedAt: now - 1000,
      session: 'dead',
    });
    const kept = await draftGroups([rows[0], recent], ROOM, undefined, now);
    expect(kept.expired).toBe(false);
    expect(kept.current.map((row) => row.id)).toEqual(['dead:1', 'dead:3']);
  });

  // Q229, Q251: a note's copy and piece rows hold JSON, not Yjs; applying
  // one as an update would throw. Fails if draftGroups takes them.
  it("leaves a note's copy and piece rows to their own readers", async () => {
    const copy = draft('s:copy', {
      data: new TextEncoder().encode('{"base":[],"mine":[]}'),
      kind: 'copy',
    });
    const piece = draft('piece:k:b', { kind: 'piece', session: 'piece' });
    const live = draft('live', { accepted: true });
    const opened = await draftGroups([copy, piece, live], ROOM);
    expect(opened.current.map((row) => row.id)).toEqual(['live']);
    expect(opened.recovery).toEqual([]);
  });

  it('drops an expired group it opened, reporting its bytes', async () => {
    const key = 'u_expired:material:mat_1';
    const rows = [draft('gone', { data: new Uint8Array([1, 2, 3]), key })];
    await putDrafts(rows);
    const report = vi.fn();
    dropExpiredGroup(rows, report);
    expect(report).toHaveBeenCalledWith('draft_unrestorable', 'expired', 3);
    await vi.waitFor(async () => expect(await readDrafts(key)).toEqual([]));
  });

  it('cannot draw update rows whose base was never stored', () => {
    const { client } = syncedClient('base');
    let update: Uint8Array = new Uint8Array();
    client.on('update', (next: Uint8Array) => {
      update = next;
    });
    client.getText('content').insert(4, ' typed');
    expect(recoveryDocument([draft('typed', { data: update })])).toBeNull();
    const whole = recoveryDocument([
      draft('state', { data: Y.encodeStateAsUpdate(client), kind: 'state' }),
    ]);
    expect(whole?.getText('content').toString()).toBe('base typed');
  });
});

/** A recorder on a client synced to a room, as the note editor sets one up. */
function noteRecorder(
  key: string,
  text: string,
  options: Partial<Parameters<typeof recordDrafts>[0]> = {}
) {
  const { client, room } = syncedClient(text);
  const recorder = recordDrafts({
    doc: client,
    ignore: (origin) => origin === REMOTE,
    key,
    limitBytes: 1024 * 1024,
    lineage: ROOM,
    ...options,
  });
  return { client, recorder, room };
}

describe('recording a note session', () => {
  it('keeps offline edits across a reload and syncs them into the same room', async () => {
    const key = 'u_1:material:reload';
    // The session's token goes with its rows (Q288).
    const { client, recorder, room } = noteRecorder(key, 'shared ', {
      token: () => grant(1),
    });
    // A remote update is the room's own: never recorded.
    Y.applyUpdate(client, Y.encodeStateAsUpdate(room), REMOTE);
    expect(recorder.sequence).toBe(0);
    recorder.disconnected();
    client.getText('content').insert(7, 'offline');
    expect(recorder.sequence).toBe(1);
    const rows = await readDrafts(key);
    // The update, and the whole document once for the offline episode.
    expect(rows.map((row) => row.kind).sort()).toEqual(['state', 'update']);

    // The tab reloads: a fresh client applies the rows, then syncs.
    const reopened = new Y.Doc();
    const { current, recovery } = await draftGroups(rows, ROOM);
    expect(recovery).toEqual([]);
    applyDrafts(reopened, current, 'restore');
    Y.applyUpdate(
      room,
      Y.encodeStateAsUpdate(reopened, Y.encodeStateVector(room))
    );
    expect(room.getText('content').toString()).toBe('shared offline');
  });

  it('writes each local update as it happens, so a killed tab loses none', async () => {
    const key = 'u_1:material:killed';
    const { client, room } = noteRecorder(key, 'base ');
    const typed = 'every key counts';
    for (const [index, character] of [...typed].entries())
      client.getText('content').insert(5 + index, character);
    // No unmount, no pagehide: the tab is gone, and what it posted is all
    // there is.
    const rows = await readDrafts(key);
    expect(rows.every((row) => row.kind === 'update')).toBe(true);
    expect(rows.map((row) => row.seq).sort((a, b) => a - b)).toEqual(
      [...typed].map((_, index) => index + 1)
    );
    const reopened = new Y.Doc();
    applyDrafts(reopened, rows, 'restore');
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(room), REMOTE);
    expect(reopened.getText('content').toString()).toBe(`base ${typed}`);
  });

  it('merges a long session into a row per run, still exact after receipts', async () => {
    const key = 'u_1:material:long';
    const { client, recorder } = noteRecorder(key, 'base ');
    const text = client.getText('content');
    const type = (count: number) => {
      for (let index = 0; index < count; index++)
        text.insert(text.length, String.fromCharCode(97 + (index % 26)));
    };
    type(100);
    // What the room holds when the receipt for edit 100 comes.
    const saved = Y.encodeStateAsUpdate(client);
    type(50);
    // 64 + 64 merged, 22 still one row each.
    let rows = await readDrafts(key);
    expect(rows).toHaveLength(2 + 22);
    expect(
      rows.filter((row) => row.seq === 64 || row.seq === 128)
    ).toHaveLength(2);
    // A receipt in the middle of a run keeps the run's row (it holds newer
    // edits too); one past it deletes it.
    await recorder.covered(100);
    rows = await readDrafts(key);
    expect(rows.map((row) => row.seq).sort((a, b) => a - b)[0]).toBe(128);
    type(10);
    rows = await readDrafts(key);
    const reopened = new Y.Doc();
    applyDrafts(reopened, rows, 'restore');
    Y.applyUpdate(reopened, saved, REMOTE);
    expect(reopened.getText('content').toString()).toBe(text.toString());
    await recorder.covered(recorder.sequence);
    expect(await readDrafts(key)).toEqual([]);
  });

  it("keeps the session's last room token on its rows, and a merged run keeps each (Q288)", async () => {
    const key = 'u_1:material:grants';
    let token: string | undefined;
    const { client } = noteRecorder(key, 'base ', { token: () => token });
    const text = client.getText('content');
    text.insert(text.length, 'a');
    token = 'token-1';
    for (let index = 0; index < 30; index++) text.insert(text.length, 'b');
    token = 'token-2';
    for (let index = 0; index < 33; index++) text.insert(text.length, 'c');
    const rows = await readDrafts(key);
    // The first 64 edits merged into one row holding both tokens.
    expect(rows.find((row) => row.seq === 64)?.grants).toEqual([
      'token-1',
      'token-2',
    ]);
    expect(rows.find((row) => row.seq === 1)).toBeUndefined();
  });

  it('keeps the stored version the tab reported on each row, and a merged run its oldest (in-place collection)', async () => {
    const key = 'u_1:material:versions';
    let version = 4;
    const { client } = noteRecorder(key, 'base ', { version: () => version });
    const text = client.getText('content');
    text.insert(text.length, 'a');
    version = 7;
    for (let index = 0; index < 64; index++) text.insert(text.length, 'b');
    const rows = await readDrafts(key);
    // The first 64 edits merged into one row: its oldest version.
    expect(rows.find((row) => row.seq === 64)?.version).toBe(4);
    expect(rows.find((row) => row.seq === 65)?.version).toBe(7);
  });

  it("marks a session's rows accepted at the first receipt covering one of its own edits, not an adopted row's (Q326)", async () => {
    const key = 'u_1:material:accepted';
    const adopted = draft('earlier:1', { data: new Uint8Array(), key });
    const { client, recorder } = noteRecorder(key, 'base ', {
      adopted: [adopted],
    });
    const text = client.getText('content');
    text.insert(text.length, 'a');
    text.insert(text.length, 'b');
    // Edit 1 is the adopted rows: covering it says nothing of this session.
    await recorder.covered(1);
    expect((await readDrafts(key)).some((row) => row.accepted)).toBe(false);
    await recorder.covered(2);
    const left = await readDrafts(key);
    expect(left.map((row) => row.seq)).toEqual([3]);
    expect(left.every((row) => row.accepted)).toBe(true);
    // Rows written from now on say so too.
    text.insert(text.length, 'c');
    expect((await readDrafts(key)).every((row) => row.accepted)).toBe(true);
  });

  it('restores online edits without a base once the room sync brings it', async () => {
    const key = 'u_1:material:online';
    const { client, room } = noteRecorder(key, 'base ');
    client.getText('content').insert(5, 'typed');
    const rows = await readDrafts(key);
    expect(rows.map((row) => row.kind)).toEqual(['update']);
    const reopened = new Y.Doc();
    applyDrafts(reopened, rows, 'restore');
    expect(reopened.getText('content').toString()).toBe('');
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(room), REMOTE);
    expect(reopened.getText('content').toString()).toBe('base typed');
  });

  it('deletes rows as receipts cover them, keeping the base while newer edits need it', async () => {
    const key = 'u_1:material:receipts';
    const { client, recorder } = noteRecorder(key, 'a');
    recorder.disconnected();
    client.getText('content').insert(1, 'b');
    const requested = recorder.sequence;
    client.getText('content').insert(2, 'c');
    await recorder.covered(requested);
    const left = await readDrafts(key);
    expect(left.map((row) => [row.kind, row.seq])).toEqual([
      ['update', 2],
      ['state', 1],
    ]);
    await recorder.covered(recorder.sequence);
    expect(await readDrafts(key)).toEqual([]);
    expect(recorder.unsaved).toBe(false);
  });

  it('keeps two tabs apart: a receipt deletes only its own rows', async () => {
    const key = 'u_1:material:tabs';
    const { client: first, recorder: one, room } = noteRecorder(key, 'x');
    const second = new Y.Doc();
    Y.applyUpdate(second, Y.encodeStateAsUpdate(room), REMOTE);
    const two = recordDrafts({
      doc: second,
      ignore: (origin) => origin === REMOTE,
      key,
      limitBytes: 1024 * 1024,
      lineage: ROOM,
    });
    first.getText('content').insert(1, ' one');
    second.getText('content').insert(1, ' two');
    await one.covered(one.sequence);
    const left = await readDrafts(key);
    expect(new Set(left.map((row) => row.session))).toEqual(
      new Set([two.session])
    );
    // The other tab's edits still reach the room from its rows.
    const reopened = new Y.Doc();
    applyDrafts(reopened, left, 'restore');
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(room), REMOTE);
    expect(reopened.getText('content').toString()).toBe('x two');
    await two.covered(two.sequence);
    expect(await readDrafts(key)).toEqual([]);
  });

  it('deletes the rows it adopted from an earlier session once a receipt covers them', async () => {
    const key = 'u_1:material:adopted';
    const earlier = draft('earlier:1', { key, session: 'earlier' });
    await putDrafts([earlier]);
    const recorder = recordDrafts({
      adopted: [earlier],
      doc: new Y.Doc(),
      ignore: () => false,
      key,
      limitBytes: 1024,
      lineage: ROOM,
    });
    expect(recorder.unsaved).toBe(true);
    await recorder.covered(recorder.sequence);
    expect(await readDrafts(key)).toEqual([]);
  });

  it('replaces the adopted rows at once after a late merge, keeping the hidden blocks as one refused row', async () => {
    const key = 'u_1:material:supersede';
    const earlier = draft('earlier:1', { key, late: true, session: 'earlier' });
    await putDrafts([earlier]);
    const { client, recorder } = noteRecorder(key, 'a', { adopted: [earlier] });
    client.getText('content').insert(1, 'merged');
    const hidden = new Y.Doc();
    hidden.getText('content').insert(0, 'hidden');
    expect(await recorder.supersede(Y.encodeStateAsUpdate(hidden))).toBe(true);
    const rows = await readDrafts(key);
    expect(rows.some((row) => row.id === earlier.id)).toBe(false);
    // The merged edit, and the whole merged document written before the
    // adopted rows went (review r3 L5).
    expect(rows.filter((row) => !row.refused).map((row) => row.kind)).toEqual([
      'update',
      'state',
    ]);
    const refused = rows.filter((row) => row.refused);
    expect(recoveryDocument(refused)?.getText('content').toString()).toBe(
      'hidden'
    );
  });

  // Review r3 L5: the merged document is written whole before the adopted
  // rows go; when it cannot be stored, they stay for the receipt.
  it('keeps the adopted rows when the merged document cannot be stored', async () => {
    const key = 'u_1:material:supersede-whole';
    const earlier = draft('earlier:1', { key, late: true, session: 'earlier' });
    await putDrafts([earlier]);
    const { client, recorder } = noteRecorder(key, 'a', { adopted: [earlier] });
    client.getText('content').insert(1, 'merged');
    const put = IDBObjectStore.prototype.put;
    const spy = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(function (this: IDBObjectStore, ...args) {
        if ((args[0] as EditDraft).id?.endsWith(':state'))
          throw new DOMException('Broken', 'UnknownError');
        return put.apply(this, args);
      });
    try {
      expect(await recorder.supersede()).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await readDrafts(key)).some((row) => row.id === earlier.id)).toBe(
      true
    );
    // Stored this time: the whole document lands, then the rows go.
    expect(await recorder.supersede()).toBe(true);
    const rows = await readDrafts(key);
    expect(rows.some((row) => row.id === earlier.id)).toBe(false);
    expect(rows.some((row) => row.kind === 'state')).toBe(true);
  });

  // Q420 (review r4 L2): a row rewritten from older ones keeps their newest
  // date, so the 7-day expiry is not restarted.
  it('dates a late, refused or hidden row as the newest of the rows it replaces', async () => {
    const day = 24 * 60 * 60 * 1000;
    const late = 'u_1:material:dated-late';
    const older = draft('older:1', {
      key: late,
      savedAt: Date.now() - 6 * day,
      session: 'older',
    });
    const newer = draft('newer:1', {
      key: late,
      savedAt: Date.now() - 5 * day,
      session: 'newer',
    });
    await putDrafts([older, newer]);
    noteRecorder(late, 'a', { adopted: [older, newer] }).recorder.late();
    expect((await readDrafts(late)).map((row) => row.savedAt)).toEqual([
      newer.savedAt,
    ]);
    const refused = 'u_1:material:dated-refused';
    const adopted = { ...newer, key: refused };
    await putDrafts([adopted]);
    const { recorder } = noteRecorder(refused, 'a', { adopted: [adopted] });
    recorder.refuse(new Uint8Array([0, 0]));
    expect((await readDrafts(refused)).map((row) => row.savedAt)).toEqual([
      newer.savedAt,
    ]);
    const hidden = 'u_1:material:dated-hidden';
    const merged = { ...newer, key: hidden };
    await putDrafts([merged]);
    const merging = noteRecorder(hidden, 'a', { adopted: [merged] });
    merging.client.getText('content').insert(1, 'merged');
    await merging.recorder.supersede(new Uint8Array([0, 0]));
    const rows = await readDrafts(hidden);
    expect(rows.find((row) => row.refused)?.savedAt).toBe(newer.savedAt);
    // This session's own edit is dated now.
    expect(
      rows.find((row) => row.kind === 'state' && !row.refused)?.savedAt
    ).toBeGreaterThan(newer.savedAt);
  });

  // Q451 (review L1, L2): a late merge refused for an unrecorded id hands
  // the old document anew. Its late row keeps the drafts' date, and what the
  // session did after its merge applied stays beside it as one refused row
  // (the next open's pieces) under a session of its own, so the late row's
  // expiry is its own. Fails if the row is dated now or the edits go.
  it("keeps a re-authored late row at its drafts' date, with the edits since the merge beside it", async () => {
    const day = 24 * 60 * 60 * 1000;
    const key = 'u_1:material:reauthor';
    const adopted = draft('older:1', {
      key,
      late: true,
      savedAt: Date.now() - 6 * day,
      session: 'older',
    });
    await putDrafts([adopted]);
    const { client, recorder } = noteRecorder(key, 'note', {
      adopted: [adopted],
    });
    const old = Y.encodeStateAsUpdate(client);
    client.getText('content').insert(4, ' merged');
    const merged = recorder.sequence;
    await recorder.supersede(undefined, true);
    client.getText('content').insert(0, 'copy ');
    recorder.late(old, adopted.savedAt, merged);
    const rows = await vi.waitFor(async () => {
      const stored = await readDrafts(key);
      expect(stored).toHaveLength(2);
      return stored;
    });
    const late = rows.find((row) => row.late);
    expect(late?.savedAt).toBe(adopted.savedAt);
    const own = rows.find((row) => row.refused);
    expect(own?.session).not.toBe(late?.session);
    const shown = new Y.Doc();
    applyDrafts(shown, own ? [own] : [], 'recovery');
    expect(shown.getText('content').toString()).toBe('copy note merged');

    // Nothing done after the merge: the late row alone.
    const quiet = 'u_1:material:reauthor-quiet';
    const second = noteRecorder(quiet, 'note');
    second.client.getText('content').insert(4, ' merged');
    second.recorder.late(old, adopted.savedAt, second.recorder.sequence);
    await vi.waitFor(async () =>
      expect((await readDrafts(quiet)).map((row) => row.late)).toEqual([true])
    );
  });

  // Review r4 N4: nothing merged (the document already held every edit), so
  // the adopted rows go with no whole document written.
  it('writes no whole document when a late merge had nothing to merge', async () => {
    const key = 'u_1:material:supersede-nothing';
    const earlier = draft('earlier:1', { key, late: true, session: 'earlier' });
    await putDrafts([earlier]);
    const { recorder } = noteRecorder(key, 'a', { adopted: [earlier] });
    expect(await recorder.supersede(undefined, false)).toBe(true);
    expect(await readDrafts(key)).toEqual([]);
  });

  it('keeps the adopted rows when the hidden blocks cannot be stored', async () => {
    const key = 'u_1:material:supersede-failing';
    const earlier = draft('earlier:1', { key, late: true, session: 'earlier' });
    await putDrafts([earlier]);
    const onStorage = vi.fn();
    const { client, recorder } = noteRecorder(key, 'a', {
      adopted: [earlier],
      onStorage,
    });
    client.getText('content').insert(1, 'merged');
    const put = IDBObjectStore.prototype.put;
    const spy = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(function (this: IDBObjectStore, ...args) {
        if ((args[0] as EditDraft).id?.endsWith(':hidden'))
          throw new DOMException('Broken', 'UnknownError');
        return put.apply(this, args);
      });
    const hidden = new Y.Doc();
    hidden.getText('content').insert(0, 'hidden');
    try {
      expect(await recorder.supersede(Y.encodeStateAsUpdate(hidden))).toBe(
        false
      );
    } finally {
      spy.mockRestore();
    }
    const rows = await readDrafts(key);
    expect(rows.some((row) => row.id === earlier.id)).toBe(true);
    expect(rows.some((row) => row.refused)).toBe(false);
    expect(onStorage).toHaveBeenCalledWith(false);
  });

  it('reports adopted rows the room cannot place before a receipt deletes them (Q237, Q360)', async () => {
    const key = 'u_1:material:unplaceable';
    const { client: elsewhere } = syncedClient('base');
    let update: Uint8Array = new Uint8Array();
    elsewhere.on('update', (next: Uint8Array) => {
      update = next;
    });
    elsewhere.getText('content').insert(4, ' typed');
    const held = draft('earlier:1', { data: update, key, session: 'earlier' });
    await putDrafts([held]);
    // The room never had the base those steps grew from.
    const { client } = syncedClient('other');
    applyDrafts(client, [held], 'restore');
    const report = vi.fn();
    const lost = vi.fn();
    const recorder = recordDrafts({
      adopted: [held],
      doc: client,
      ignore: (origin) => origin === REMOTE,
      key,
      limitBytes: 1024 * 1024,
      lineage: ROOM,
      onLost: lost,
      report,
    });
    await recorder.covered(recorder.sequence);
    expect(await readDrafts(key)).toEqual([]);
    expect(report.mock.calls).toEqual([
      ['draft_unrestorable', 'base_missing', draftBytes([held])],
    ]);
    // The user hears it too (r6 N1).
    expect(lost).toHaveBeenCalledOnce();
  });

  it('writes the whole document at unmount only when unsaved work outgrew it', async () => {
    const key = 'u_1:material:unmount';
    const { client, recorder } = noteRecorder(key, 'a');
    client.getText('content').insert(1, 'b');
    await recorder.covered(recorder.sequence);
    // Saved: nothing to keep.
    await recorder.dispose();
    expect(await readDrafts(key)).toEqual([]);
    const next = noteRecorder(key, 'a');
    next.client.getText('content').insert(1, 'c');
    await next.recorder.dispose();
    const rows = await readDrafts(key);
    expect(rows.map((row) => [row.kind, row.seq])).toEqual([
      ['update', 1],
      ['state', 1],
    ]);
    expect(recoveryDocument(rows)?.getText('content').toString()).toBe('ac');
  });

  it('reports the offline byte bound, stores nothing past it, and lifts it on reconnect', async () => {
    const key = 'u_1:material:limit';
    const onLimit = vi.fn();
    const report = vi.fn();
    const { client, recorder } = noteRecorder(key, '', {
      limitBytes: 64,
      onLimit,
      report,
    });
    // Online, the server enforces the real limits.
    client.getText('content').insert(0, 'x'.repeat(100));
    expect(onLimit).not.toHaveBeenCalled();
    recorder.disconnected();
    expect(onLimit).toHaveBeenLastCalledWith(true);
    // Past the bound nothing more is stored: what was held stays, with the
    // whole note the update rows need as their base.
    client.getText('content').insert(0, 'y');
    const rows = await readDrafts(key);
    expect(rows.filter((row) => row.kind === 'state')).toHaveLength(1);
    const text = new Y.Doc();
    applyDrafts(text, rows, 'restore');
    expect(text.getText('content').toString()).toBe('x'.repeat(100));
    expect(report).not.toHaveBeenCalled();
    recorder.connected();
    expect(onLimit).toHaveBeenLastCalledWith(false);
    // The episode is reported once it is over, with what the device held.
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'offline_episode',
      'unreachable',
      recorder.unsavedBytes
    );
    expect(recorder.unsavedBytes).toBeGreaterThan(100);
    recorder.connected();
    expect(report).toHaveBeenCalledOnce();
  });

  it('retries the whole document at most every 5 s while storage keeps failing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const key = 'u_1:material:storm';
    const onStorage = vi.fn();
    const { client } = noteRecorder(key, 'a', { onStorage });
    const put = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
    const wholeTries = () =>
      put.mock.calls.filter(([row]) => (row as EditDraft).kind === 'state')
        .length;
    try {
      for (let index = 0; index < 20; index++) {
        client.getText('content').insert(1, 'x');
        await readDrafts(key);
        await vi.advanceTimersByTimeAsync(100);
      }
      await readDrafts(key);
      // Typing for 2 s: one whole document, not one per key.
      expect(wholeTries()).toBe(1);
      await vi.advanceTimersByTimeAsync(2900);
      await readDrafts(key);
      expect(wholeTries()).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      await readDrafts(key);
      expect(wholeTries()).toBe(2);
      // Storage works again: the next retry lands with everything.
      put.mockRestore();
      await vi.advanceTimersByTimeAsync(5000);
      const rows = await readDrafts(key);
      expect(onStorage).toHaveBeenLastCalledWith(true);
      const restored = new Y.Doc();
      applyDrafts(restored, rows, 'restore');
      expect(restored.getText('content').toString()).toBe(
        client.getText('content').toString()
      );
    } finally {
      put.mockRestore();
      vi.useRealTimers();
    }
  });

  it('retries nothing while storage fails if receipts covered every edit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const key = 'u_1:material:saved-failing';
    const onStorage = vi.fn();
    const report = vi.fn();
    const { client, recorder } = noteRecorder(key, 'a', { onStorage, report });
    const put = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
    const wholeTries = () =>
      put.mock.calls.filter(([row]) => (row as EditDraft).kind === 'state')
        .length;
    try {
      // Three typing pauses, each saved; the receipts' deletes go through.
      for (const typed of ['b', 'c', 'd']) {
        client.getText('content').insert(1, typed);
        // The failed append is answered before the receipt comes.
        await readDrafts(key);
        await recorder.covered(recorder.sequence);
        await readDrafts(key);
        await vi.advanceTimersByTimeAsync(5000);
      }
      // Idle for 30 s with the store failing: nothing is unsaved.
      for (let second = 0; second < 30; second += 5) {
        await vi.advanceTimersByTimeAsync(5000);
        await readDrafts(key);
      }
      expect(wholeTries()).toBe(0);
      // The store still fails: one report, and it never reads as working.
      expect(onStorage).toHaveBeenCalledExactlyOnceWith(false);
      expect(report).toHaveBeenCalledExactlyOnceWith(
        'draft_storage_failed',
        'quota',
        expect.any(Number)
      );
      // Storage works again: no row of saved content is left behind.
      put.mockRestore();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await readDrafts(key)).toEqual([]);
    } finally {
      put.mockRestore();
      vi.useRealTimers();
    }
  });

  it('reports a storage failure and its recovery, and keeps editing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const key = 'u_1:material:storage';
    const onStorage = vi.fn();
    const report = vi.fn();
    const { client } = noteRecorder(key, '', { onStorage, report });
    const put = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
    try {
      client.getText('content').insert(0, 'a');
      // Answered after the failed append.
      await readDrafts(key);
      expect(onStorage).toHaveBeenLastCalledWith(false);
      expect(report).toHaveBeenCalledExactlyOnceWith(
        'draft_storage_failed',
        'quota',
        expect.any(Number)
      );
      // The whole-document retry runs at once and fails too.
      await vi.advanceTimersByTimeAsync(0);
      await readDrafts(key);
      put.mockRestore();
      client.getText('content').insert(1, 'b');
      // Editing goes on; the next retry, 5 s after the last, holds the
      // whole document, so nothing the failed writes lost is missing.
      await vi.advanceTimersByTimeAsync(5000);
      const rows = await readDrafts(key);
      expect(onStorage).toHaveBeenLastCalledWith(true);
      expect(rows.map((row) => row.kind).sort()).toEqual(['state', 'update']);
      const restored = new Y.Doc();
      applyDrafts(restored, rows, 'restore');
      expect(restored.getText('content').toString()).toBe('ab');
      expect(report).toHaveBeenCalledOnce();
    } finally {
      put.mockRestore();
      vi.useRealTimers();
    }
  });

  it('holds a storage failure made offline until the room is back', async () => {
    const key = 'u_1:material:offline-storage';
    const report = vi.fn();
    const { client, recorder } = noteRecorder(key, '', { report });
    recorder.disconnected();
    const put = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
    client.getText('content').insert(0, 'offline');
    await readDrafts(key);
    put.mockRestore();
    // Sent offline, the report would only fail.
    expect(report).not.toHaveBeenCalled();
    recorder.connected();
    expect(report.mock.calls.map(([kind, reason]) => [kind, reason])).toEqual([
      ['draft_storage_failed', 'quota'],
      ['offline_episode', 'unreachable'],
    ]);
  });

  it('keeps a late session as one whole late document, which the next editor merges', async () => {
    const key = 'u_1:material:late';
    const { client, recorder } = noteRecorder(key, 'kept ');
    client.getText('content').insert(5, 'late');
    recorder.late();
    // Recording stopped: later typing writes nothing.
    client.getText('content').insert(0, 'x');
    const rows = await readDrafts(key);
    expect(rows.map((row) => [row.kind, row.late])).toEqual([['state', true]]);
    expect((await draftGroups(rows, ROOM)).current).toEqual(rows);
    const shown = new Y.Doc();
    applyDrafts(shown, rows, 'late');
    expect(shown.getText('content').toString()).toBe('kept late');
  });

  it('keeps a refused late merge as the document its edits are in', async () => {
    const key = 'u_1:material:refused-late';
    const { recorder } = noteRecorder(key, 'current');
    const old = new Y.Doc();
    old.getText('content').insert(0, 'old edits');
    recorder.refuse(Y.encodeStateAsUpdate(old));
    const rows = await readDrafts(key);
    expect(rows.map((row) => [row.kind, row.refused])).toEqual([
      ['state', true],
    ]);
    const shown = new Y.Doc();
    applyDrafts(shown, rows, 'recovery');
    expect(shown.getText('content').toString()).toBe('old edits');
  });

  it('reports no offline episode for a draft send hold, even with the browser offline in it (Q360)', async () => {
    const key = 'u_1:material:held-episode';
    const report = vi.fn();
    const { client, recorder } = noteRecorder(key, '', { report });
    recorder.disconnected(true);
    recorder.disconnected();
    client.getText('content').insert(0, 'held');
    await readDrafts(key);
    recorder.connected();
    // The next episode is an editing one again.
    recorder.disconnected();
    recorder.connected();
    expect(report.mock.calls.map(([kind]) => kind)).toEqual([
      'offline_episode',
    ]);
  });

  it('keeps a refused session as one whole refused document', async () => {
    const key = 'u_1:material:refused';
    const { client, recorder } = noteRecorder(key, 'kept ');
    client.getText('content').insert(5, 'refused');
    recorder.refuse();
    // Recording stopped: later typing writes nothing.
    client.getText('content').insert(0, 'x');
    const rows = await readDrafts(key);
    expect(rows.map((row) => [row.kind, row.refused])).toEqual([
      ['state', true],
    ]);
    const { current, recovery } = await draftGroups(rows, ROOM);
    expect(current).toEqual([]);
    const shown = new Y.Doc();
    applyDrafts(shown, recovery, 'recovery');
    expect(shown.getText('content').toString()).toBe('kept refused');
  });
});

describe('recording a source session', () => {
  const SOURCE = 'source:f_1:epoch:1@sha';
  const MOVED = 'source:f_1:epoch:2@sha';

  /** An Office-like session: the base bytes beside the rows, the bound on
   * the whole state. */
  function sourceRecorder(
    key: string,
    text: string,
    options: Partial<Parameters<typeof recordDrafts>[0]> = {}
  ) {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, text);
    const recorder = recordDrafts({
      base: { bytes: new Uint8Array([7]), sha: 'sha' },
      doc,
      ignore: (origin) => origin === 'restore',
      key,
      limitBytes: 1024 * 1024,
      limitsState: true,
      lineage: SOURCE,
      ...options,
    });
    return { doc, recorder };
  }
  const states = async (key: string) =>
    (await readDrafts(key))
      .filter((row) => row.kind === 'state')
      .map((row) => row.seq);

  it('appends each update and writes the whole state once per offline episode and at unmount', async () => {
    const key = 'u_1:file:episodes';
    const { doc, recorder } = sourceRecorder(key, 'one');
    const text = doc.getText('source');
    text.insert(3, ' two');
    expect(await states(key)).toEqual([]);
    recorder.disconnected();
    text.insert(7, ' three');
    text.insert(13, ' four');
    // One whole state for the episode, taken when it started.
    expect(await states(key)).toEqual([1]);
    recorder.connected();
    recorder.disconnected();
    expect(await states(key)).toEqual([3]);
    text.insert(18, ' five');
    await recorder.dispose();
    const rows = await readDrafts(key);
    expect(rows.filter((row) => row.kind === 'update')).toHaveLength(4);
    expect(await states(key)).toEqual([4]);
    expect(await readDraftBase(key, 'sha')).toEqual(new Uint8Array([7]));
    // The rows draw the document in another lineage too.
    expect(
      recoveryDocument((await draftGroups(rows, MOVED)).recovery)
        ?.getText('source')
        .toString()
    ).toBe('one two three four five');
  });

  it('stores the base beside a refused state once its download lands', async () => {
    const key = 'u_1:file:base-downloading';
    let land!: (bytes: Uint8Array) => void;
    const bytes = new Promise<Uint8Array>((resolve) => {
      land = resolve;
    });
    // The room opens while the base downloads (useSourceSession).
    const { doc, recorder } = sourceRecorder(key, 'one', {
      base: { bytes, sha: 'sha-late' },
    });
    doc.getText('source').insert(3, ' two');
    const refused = recorder.refuse();
    expect(await readDraftBase(key, 'sha-late')).toBeUndefined();
    land(new Uint8Array([8]));
    await vi.waitFor(async () =>
      expect(await readDraftBase(key, 'sha-late')).toEqual(new Uint8Array([8]))
    );
    expect((await readDrafts(key)).map((row) => row.id)).toEqual([refused.id]);
  });

  it('bounds a source by what is unsaved, not by everything typed since it opened', async () => {
    const key = 'u_1:file:saved-bound';
    const onLimit = vi.fn();
    const { doc, recorder } = sourceRecorder(key, 'x'.repeat(100), {
      limitBytes: 2000,
      onLimit,
    });
    const text = doc.getText('source');
    // Twenty-five replace-alls, each saved: far more than 2000 bytes of
    // updates, none of them unsaved.
    for (let round = 0; round < 25; round++) {
      text.delete(0, text.length);
      text.insert(0, String(round).padEnd(100, 'y'));
      await recorder.covered(recorder.sequence);
    }
    recorder.disconnected();
    expect(onLimit).not.toHaveBeenCalled();
    expect(await readDrafts(key)).toEqual([]);
  });

  it('bounds offline edits by the whole state they make', async () => {
    const key = 'u_1:file:bound';
    const onLimit = vi.fn();
    const { doc, recorder } = sourceRecorder(key, 'x'.repeat(500), {
      limitBytes: 600,
      onLimit,
    });
    doc.getText('source').insert(0, 'a');
    recorder.disconnected();
    // The state (500 bytes of text and its encoding) fits; edits on top of
    // it cross the bound, though they alone are far below it.
    expect(onLimit).not.toHaveBeenCalled();
    doc.getText('source').insert(0, 'y'.repeat(120));
    expect(onLimit).toHaveBeenLastCalledWith(true);
    expect(recorder.unsavedBytes).toBeLessThan(600);
    recorder.connected();
    expect(onLimit).toHaveBeenLastCalledWith(false);
  });

  // The live path of a source whose file moved on (useSourceSession's
  // `replace`): snapshot, report, then mark the lineage's rows.
  async function oldState(key: string, text: string) {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, text);
    const data = Y.encodeStateAsUpdate(doc);
    await putDrafts([
      draft(`${key}:old:state`, { data, key, kind: 'state', lineage: SOURCE }),
    ]);
    return readDrafts(key);
  }

  it('marks an adopted-only session reported and counts its bytes', async () => {
    const key = 'u_1:file:adopted';
    const adopted = await oldState(key, 'kept from the last visit');
    const doc = new Y.Doc();
    applyDrafts(doc, adopted, 'restore');
    const recorder = recordDrafts({
      adopted,
      doc,
      ignore: (origin) => origin === 'restore',
      key,
      limitBytes: 1024 * 1024,
      limitsState: true,
      lineage: SOURCE,
    });
    // Nothing typed: the snapshot writes nothing, the adopted rows count.
    await recorder.snapshot();
    expect(recorder.unsavedBytes).toBe(draftBytes(adopted));
    await markDraftsReported(
      key,
      adopted.map((row) => row.id)
    );
    const report = vi.fn();
    reportRecoveryGroup(
      (await draftGroups(await readDrafts(key), MOVED)).recovery,
      report,
      false
    );
    expect(report).not.toHaveBeenCalled();
  });

  it('reports a new episode over rows a kept epoch left marked', async () => {
    const key = 'u_1:file:paused';
    const marked = await oldState(key, 'marked during a pause');
    await markDraftsReported(
      key,
      marked.map((row) => row.id)
    );
    // The pause ended without a new epoch: the next open adopts the marked
    // rows as current, types, and closes before a receipt.
    const adopted = (await draftGroups(await readDrafts(key), SOURCE)).current;
    const doc = new Y.Doc();
    applyDrafts(doc, adopted, 'restore');
    const recorder = recordDrafts({
      adopted,
      doc,
      ignore: (origin) => origin === 'restore',
      key,
      limitBytes: 1024 * 1024,
      limitsState: true,
      lineage: SOURCE,
    });
    doc.getText('source').insert(0, 'new ');
    await recorder.dispose();
    // The file then moves on: the group holds the marked row and the new
    // update and state.
    const group = (await draftGroups(await readDrafts(key), MOVED)).recovery;
    expect(group.map((row) => !!row.reported).sort()).toEqual([
      false,
      false,
      true,
    ]);
    const report = vi.fn();
    reportRecoveryGroup(group, report, false);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'other_epoch_draft',
      'reopen',
      draftBytes(group)
    );
  });
});

/** Web Locks in this process: shared and exclusive modes, `ifAvailable`, and
 * requests that wait until the lock frees. */
class Locks {
  private readonly held = new Map<
    string,
    { count: number; exclusive: boolean }
  >();
  private readonly waiting: (() => void)[] = [];
  async request<T>(
    name: string,
    { ifAvailable = false, mode = 'exclusive' }: LockOptions,
    granted: (lock: Lock | null) => T
  ): Promise<Awaited<T>> {
    const free = () => {
      const lock = this.held.get(name);
      return !lock || (mode === 'shared' && !lock.exclusive);
    };
    if (!free()) {
      if (ifAvailable) return await granted(null);
      while (!free())
        await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    const lock = this.held.get(name) ?? {
      count: 0,
      exclusive: mode === 'exclusive',
    };
    lock.count++;
    this.held.set(name, lock);
    try {
      return await granted({ mode, name });
    } finally {
      if (--lock.count === 0) this.held.delete(name);
      for (const wake of this.waiting.splice(0)) wake();
    }
  }
  query(): Promise<LockManagerSnapshot> {
    return Promise.resolve({
      held: [...this.held].map(([name, { exclusive }]) => ({
        mode: exclusive ? ('exclusive' as const) : ('shared' as const),
        name,
      })),
      pending: [],
    });
  }
}

/** The collaboration service's `/drafts`: each request waits for `answer`. */
const requests: { body: Uint8Array; headers: Headers; url: URL }[] = [];
async function persisted(
  input: URL | RequestInfo,
  init?: RequestInit
): Promise<Response> {
  requests.push({
    body: new Uint8Array(init?.body as ArrayBuffer),
    headers: new Headers(init?.headers),
    url: new URL(String(input)),
  });
  return Response.json({ type: 'checkpoint-persisted' });
}
const fetchDrafts = vi.fn(persisted);
vi.stubGlobal('fetch', fetchDrafts);

function answer(status: number, refusal?: string) {
  fetchDrafts.mockImplementationOnce(async (input, init) => {
    requests.push({
      body: new Uint8Array(init?.body as ArrayBuffer),
      headers: new Headers(init?.headers),
      url: new URL(String(input)),
    });
    return Response.json({ class: refusal }, { status });
  });
}

/** A document's token endpoint, write access in `room`. */
function tokens(room: string) {
  return {
    post: vi.fn(async (_path: string) => ({
      access: 'write',
      room,
      token: 'room-token',
      url: 'wss://collab.test',
    })),
  };
}

/** Rows a closed tab left: its whole note and one update typed after it. */
async function leftRows(key: string, lineage = ROOM, base?: string) {
  const { client } = syncedClient('base');
  const state = Y.encodeStateAsUpdate(client);
  let typed: Uint8Array = new Uint8Array();
  client.once('update', (update: Uint8Array) => {
    typed = update;
  });
  client.getText('content').insert(4, ' typed');
  const session = crypto.randomUUID();
  const rows = [
    draft(`${session}:state`, {
      base,
      data: state,
      key,
      kind: 'state',
      lineage,
      session,
    }),
    draft(`${session}:2`, { base, data: typed, key, lineage, seq: 2, session }),
  ];
  await putDrafts(rows, base ? new Uint8Array([1]) : undefined);
  return rows;
}

describe('the draft sweep sending', () => {
  const locks = new Locks();
  // Each test sends under a full update allowance (allowance.ts).
  beforeEach(() => resetAllowance());
  beforeAll(() => {
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: locks,
    });
  });
  afterAll(() => {
    Reflect.deleteProperty(navigator, 'locks');
  });

  /** The drafts module as a later page load has it (nothing settled yet). */
  async function nextPageLoad() {
    vi.resetModules();
    return import('./editDrafts');
  }

  /** The next request waits until the returned release. */
  function held() {
    let release!: () => void;
    fetchDrafts.mockImplementationOnce(async (input, init) => {
      requests.push({
        body: new Uint8Array(init?.body as ArrayBuffer),
        headers: new Headers(init?.headers),
        url: new URL(String(input)),
      });
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return new Response('{}');
    });
    return () => release();
  }

  it('sends the current rows with the token and deletes them after the receipt', async () => {
    const key = 'u_send:material:mat_1';
    await leftRows(key);
    const moved = draft('send-old', {
      key,
      lineage: 'material:mat_1:schema:0',
    });
    const refused = draft('send-no', { key, refused: true });
    await putDrafts([moved, refused]);
    requests.length = 0;
    const release = held();
    const sweep = sweepDrafts('u_send', tokens(ROOM));
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const [sent] = requests;
    // One URL for every document: the room travels in a header.
    expect(String(sent.url)).toBe('https://collab.test/drafts');
    expect(sent.headers.get('x-capy-room')).toBe(ROOM);
    expect(sent.headers.get('authorization')).toBe('Bearer room-token');
    // One update, merged in the drafts worker, holding the closed tab's note
    // and its typing.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, sent.body);
    expect(doc.getText('content').toString()).toBe('base typed');
    // Nothing goes before the receipt.
    expect(await readDrafts(key)).toHaveLength(4);
    release();
    await sweep;
    // Another lineage and the refused row wait for the next open.
    expect((await readDrafts(key)).map((row) => row.id).sort()).toEqual([
      'send-no',
      'send-old',
    ]);
  });

  // Review r1 L4: an expired session's rows wait for the next open while a
  // newer session's rows of the same lineage go. Fails if they go with them
  // or keep them back.
  it('sends no session whose last edit is over 7 days old, and keeps its rows for the next open', async () => {
    const key = 'u_old:material:mat_1';
    const old = new Y.Doc();
    old.getText('content').insert(0, 'old');
    await putDrafts([
      draft('old:state', {
        data: Y.encodeStateAsUpdate(old),
        key,
        kind: 'state',
        savedAt: Date.now() - DRAFT_EXPIRY_MS - 1,
        session: 'old',
      }),
    ]);
    await leftRows(key);
    requests.length = 0;
    storeNext();
    await sweepDrafts('u_old', tokens(ROOM));
    expect(requests).toHaveLength(1);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, requests[0].body);
    expect(doc.getText('content').toString()).toBe('base typed');
    expect((await readDrafts(key)).map((row) => row.id)).toEqual(['old:state']);
  });

  // Q229, Q251: a note's copy merges in its editor and its pieces wait
  // there. Fails if the sweep sends either with the Yjs rows.
  it("never sends a note's copy or piece rows, and keeps them for the editor", async () => {
    const key = 'u_copy:material:mat_1';
    await putDrafts([
      draft('c:copy', {
        data: new TextEncoder().encode('{"base":[],"mine":[]}'),
        key,
        kind: 'copy',
        session: 'c',
      }),
      draft('piece:x', {
        data: new TextEncoder().encode('{"block":"b"}'),
        key,
        kind: 'piece',
        session: 'piece',
      }),
    ]);
    await leftRows(key);
    requests.length = 0;
    storeNext();
    await sweepDrafts('u_copy', tokens(ROOM));
    expect(requests).toHaveLength(1);
    const doc = new Y.Doc();
    Y.applyUpdate(doc, requests[0].body);
    expect(doc.getText('content').toString()).toBe('base typed');
    expect((await readDrafts(key)).map((row) => row.id).sort()).toEqual([
      'c:copy',
      'piece:x',
    ]);
  });

  it('skips a document an editor has open, and sends it once the editor closed', async () => {
    const key = 'u_open:material:mat_1';
    await leftRows(key);
    const recorder = recordDrafts({
      doc: new Y.Doc(),
      ignore: () => false,
      key,
      limitBytes: 1024 * 1024,
      lineage: ROOM,
    });
    const api = tokens(ROOM);
    requests.length = 0;
    await sweepDrafts('u_open', api);
    expect(api.post).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    await recorder.dispose();
    await sweepDrafts('u_open', api);
    expect(requests).toHaveLength(1);
    expect(await readDrafts(key)).toEqual([]);
  });

  it('keeps the rows on no answer for the next trigger, and on a busy one for the next page load', async () => {
    const key = 'u_offline:material:mat_1';
    await leftRows(key);
    requests.length = 0;
    fetchDrafts.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await sweepDrafts('u_offline', tokens(ROOM));
    expect(await readDrafts(key)).toHaveLength(2);
    // Back online: sent again, and the service is busy.
    answer(503, 'unavailable');
    await sweepDrafts('u_offline', tokens(ROOM), { cleanup: false });
    expect(requests).toHaveLength(1);
    expect(await readDrafts(key)).toHaveLength(2);
    // Later triggers of this page load send nothing (no merge, no upload).
    await sweepDrafts('u_offline', tokens(ROOM), { cleanup: false });
    expect(requests).toHaveLength(1);
    const later = await nextPageLoad();
    await later.sweepDrafts('u_offline', tokens(ROOM));
    expect(requests).toHaveLength(2);
    expect(await readDrafts(key)).toEqual([]);
  });

  /** Holds back the timers set for BUSY_RETRY_MS, which the test runs
   * itself (`held`); other timers run as usual. A real one would fire into a
   * later test. */
  function heldBusyRetries() {
    const held: (() => void)[] = [];
    const later = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: () => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms !== BUSY_RETRY_MS) return later(handler, ms, ...rest);
      held.push(handler);
      return later(() => undefined, 0);
    }) as typeof setTimeout);
    return { held, restore: () => spy.mockRestore() };
  }

  // Epo 2026-11-23: a group answered busy (another group of the user's is
  // unfinished) keeps its rows and goes again 10 s later, silently.
  it('sends a group answered busy again 10 s later', async () => {
    const key = 'u_busy:material:mat_1';
    await leftRows(key);
    requests.length = 0;
    const { held, restore } = heldBusyRetries();
    try {
      answer(409, 'busy');
      await sweepDrafts('u_busy', tokens(ROOM));
      expect(requests).toHaveLength(1);
      expect(await readDrafts(key)).toHaveLength(2);
      expect(held).toHaveLength(1);
      held[0]();
      await vi.waitFor(async () => expect(await readDrafts(key)).toEqual([]));
      expect(requests).toHaveLength(2);
    } finally {
      restore();
    }
  });

  // Round 6, finding 1: a group answered busy ends the sweep's sends, as
  // every later group of the user's would be busy too; the busy retry sends
  // them all. Fails with the document's second group sent behind the busy
  // one (each first piece uploaded again every 10 s for nothing).
  it('sends no group after one answered busy', async () => {
    const key = 'u_busy_two:material:mat_1';
    await leftRows(key);
    await leftRows(key, `${ROOM}@b`);
    requests.length = 0;
    const { held, restore } = heldBusyRetries();
    try {
      answer(409, 'busy');
      await sweepDrafts('u_busy_two', tokens(ROOM));
      expect(requests).toHaveLength(1);
      expect(await readDrafts(key)).toHaveLength(4);
      expect(held).toHaveLength(1);
      held[0]();
      await vi.waitFor(async () => expect(await readDrafts(key)).toEqual([]));
      expect(requests).toHaveLength(3);
    } finally {
      restore();
    }
  });

  it('marks a refused group refused when it draws on its own, leaves one that does not for the editor, and sends neither again', async () => {
    const key = 'u_refused:material:mat_1';
    await leftRows(key);
    // Update rows alone need the room's note: they stay for the editor.
    const bare = 'u_refused:material:mat_2';
    const [state, typed] = await leftRows(bare);
    await deleteDrafts([state]);
    requests.length = 0;
    answer(422, 'limit');
    answer(422, 'limit');
    const api = tokens(ROOM);
    await sweepDrafts('u_refused', api);
    expect(requests).toHaveLength(2);
    expect((await readDrafts(key)).every((row) => row.refused)).toBe(true);
    expect(await readDrafts(bare)).toEqual([{ ...typed, held: true }]);
    // A later page load sends neither (and the room records no second
    // incident); the editor's next open takes both.
    const later = await nextPageLoad();
    await later.sweepDrafts('u_refused', api);
    expect(requests).toHaveLength(2);
    expect(
      (await later.draftGroups(await readDrafts(bare), ROOM)).current
    ).toHaveLength(1);
  });

  // Merge view review r2 L3 (Q421): rows held as hidden typing are a group
  // of their own; refused rows beside them keep their reason.
  it('keeps hidden rows apart from refused rows of the same lineage', async () => {
    const limit = draft('l:state', {
      kind: 'state',
      refused: true,
      session: 'l',
    });
    const typed = draft('h:state', {
      hidden: true,
      kind: 'state',
      refused: true,
      session: 'h',
    });
    const first = await draftGroups([limit, typed], ROOM);
    expect(first).toMatchObject({
      hidden: false,
      recovery: [limit],
      refused: true,
    });
    expect(await draftGroups([typed], ROOM)).toMatchObject({
      hidden: true,
      recovery: [typed],
    });
  });

  it('leaves a group only the editor can send for its next open, without sending it again', async () => {
    const keys = ['too_large', 'unheld', 'unassigned', 'lineage', 'hidden'].map(
      (_, index) => `u_waits:material:mat_${index}`
    );
    for (const key of keys) await leftRows(key);
    requests.length = 0;
    answer(413, 'too_large');
    answer(409, 'unheld');
    answer(409, 'unassigned');
    answer(409, 'lineage');
    answer(409, 'hidden');
    await sweepDrafts('u_waits', tokens(ROOM));
    expect(requests).toHaveLength(5);
    for (const key of keys)
      expect((await readDrafts(key)).every((row) => row.held)).toBe(true);
    const later = await nextPageLoad();
    await later.sweepDrafts('u_waits', tokens(ROOM));
    expect(requests).toHaveLength(5);
    // Review r1 V-N4 (Q410): the `hidden` group's rows say why, so the
    // editor's next open labels its pieces typed where someone deleted.
    const hidden = await readDrafts(keys[4]);
    expect(hidden.every((row) => row.hidden)).toBe(true);
    expect((await readDrafts(keys[3])).some((row) => row.hidden)).toBe(false);
    expect(await later.draftGroups(hidden, ROOM)).toMatchObject({
      hidden: true,
      refused: true,
    });
  });

  it('marks a late group late for the editor to merge, and sends it no more', async () => {
    const key = 'u_late:material:mat_1';
    await leftRows(key);
    requests.length = 0;
    answer(409, 'late');
    const api = tokens(ROOM);
    await sweepDrafts('u_late', api);
    expect(requests).toHaveLength(1);
    const rows = await readDrafts(key);
    expect(rows.map((row) => [row.late, row.held])).toEqual([
      [true, undefined],
      [true, undefined],
    ]);
    const later = await nextPageLoad();
    await later.sweepDrafts('u_late', api);
    expect(requests).toHaveLength(1);
    // The editor's next open takes them, as late rows.
    expect((await later.draftGroups(rows, ROOM)).current).toHaveLength(2);
  });

  // Q451 (review L3): a late editor's clean try opens the note afresh only
  // when every row it took went in a group the room admitted; a held row no
  // group takes keeps the merge. Fails if the groups' answers alone decide.
  it("counts a late editor's clean try admitted only when every row it took went in an admitted group", async () => {
    const key = 'u_clean:material:mat_1';
    const room = {
      access: 'write' as const,
      room: ROOM,
      token: 'room-token',
      url: 'wss://collab.test',
    };
    const rows = await leftRows(key);
    const held = draft('clean-held', { held: true, key });
    await putDrafts([held]);
    requests.length = 0;
    const taken = new Set([...rows.map((row) => row.id), held.id]);
    expect(await sendLateDrafts(key, room, taken, () => true)).toBe(false);
    expect(requests).toHaveLength(1);
    const again = await leftRows(key);
    const ids = new Set(again.map((row) => row.id));
    expect(await sendLateDrafts(key, room, ids, () => true)).toBe(true);
  });

  // Review of 43fae032a, finding 2: each piece names its group, place and
  // count, so the room admits the whole or none of it.
  it('sends a group larger than a piece as pieces of at most 2 MiB, in order, naming their group, and its rows go once the last is stored', async () => {
    const big = 'u_pieces:material:mat_big';
    const doc = new Y.Doc();
    let update: Uint8Array = new Uint8Array();
    doc.once('update', (bytes: Uint8Array) => {
      update = bytes;
    });
    const text = 'x'.repeat(5 * 1024 * 1024);
    doc.getText('content').insert(0, text);
    await putDrafts([
      draft(`big-${crypto.randomUUID()}`, { data: update, key: big }),
    ]);
    requests.length = 0;
    await sweepDrafts('u_pieces', tokens(ROOM));
    expect(requests.length).toBeGreaterThan(2);
    const room = new Y.Doc();
    const places = requests.map(({ headers }) =>
      headers.get('x-capy-group')?.split(',')
    );
    const id = places[0]?.[0];
    expect(id).toMatch(GROUP_ID);
    expect(places).toEqual(
      requests.map((_, index) => [id, String(index), String(requests.length)])
    );
    for (const { body } of requests) {
      expect(body.byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
      Y.applyUpdate(room, body);
      expect(room.store.pendingStructs).toBeNull();
    }
    expect(room.getText('content').toString()).toBe(text);
    expect(await readDrafts(big)).toEqual([]);
  });

  // Epo 2026-12-28: a group sent whole that takes the room too much memory
  // decoded goes again at once in pieces of 1 MiB; refused so too, its rows
  // stay for the editor.
  it('sends a group answered split again in smaller pieces, once', async () => {
    const dense = async (key: string) => {
      const doc = new Y.Doc();
      doc.getText('content').insert(0, 'z'.repeat(1.5 * 1024 * 1024));
      await putDrafts([
        draft(`dense-${crypto.randomUUID()}`, {
          data: Y.encodeStateAsUpdate(doc),
          key,
        }),
      ]);
      requests.length = 0;
    };
    const places = () =>
      requests.map(({ headers }) =>
        headers.get('x-capy-group')?.split(',').slice(1)
      );
    await dense('u_split:material:mat_1');
    answer(413, 'split');
    await sweepDrafts('u_split', tokens(ROOM));
    expect(places()).toEqual([undefined, ['0', '2'], ['1', '2']]);
    expect(await readDrafts('u_split:material:mat_1')).toEqual([]);

    await dense('u_split_again:material:mat_1');
    answer(413, 'split');
    answer(413, 'split');
    await sweepDrafts('u_split_again', tokens(ROOM));
    expect(places()).toEqual([undefined, ['0', '2']]);
    const [left] = await readDrafts('u_split_again:material:mat_1');
    expect(left).toMatchObject({ held: true });
  });

  /** A group of one 5 MiB row (four pieces): its key, text and update. */
  async function bigGroup(key: string) {
    const doc = new Y.Doc();
    let update: Uint8Array = new Uint8Array();
    doc.once('update', (bytes: Uint8Array) => {
      update = bytes;
    });
    const text = 'y'.repeat(5 * 1024 * 1024);
    doc.getText('content').insert(0, text);
    await putDrafts([
      draft(`big-${crypto.randomUUID()}`, { data: update, key }),
    ]);
    requests.length = 0;
    return text;
  }

  /** The rows left, applied in order. */
  async function rowsText(key: string) {
    const room = new Y.Doc();
    for (const row of await readDrafts(key)) Y.applyUpdate(room, row.data);
    return room.getText('content').toString();
  }

  function storeNext() {
    fetchDrafts.mockImplementationOnce(async (input, init) => {
      requests.push({
        body: new Uint8Array(init?.body as ArrayBuffer),
        headers: new Headers(init?.headers),
        url: new URL(String(input)),
      });
      return Response.json({ type: 'checkpoint-persisted' });
    });
  }

  /**
   * The room's draft groups (`draft_piece`, collaboration-rs room.rs) as a
   * send meets them: pieces taken in order and held until the last, a piece
   * the group holds already taken as held, and any other refused
   * `unavailable`, the group dropped. `script` names what happens at a
   * request (by its number): `too_fast` refuses it and drops the group, as
   * an allowance refusal does; `lost` takes the piece and loses its answer.
   * Returns the restore of the default answer.
   */
  function draftRoom(script: Record<number, 'lost' | 'too_fast'>) {
    const groups = new Map<string, number>();
    let number = 0;
    fetchDrafts.mockImplementation(async (input, init) => {
      requests.push({
        body: new Uint8Array(init?.body as ArrayBuffer),
        headers: new Headers(init?.headers),
        url: new URL(String(input)),
      });
      const step = script[number++];
      const place = new Headers(init?.headers).get('x-capy-group') ?? '';
      const [id, at, count] = place.split(',');
      const [index, total] = [Number(at), Number(count)];
      if (step === 'too_fast') {
        groups.delete(id);
        return Response.json({ class: 'too_fast' }, { status: 429 });
      }
      const next = groups.get(id);
      if (next !== undefined && index < next)
        return Response.json({ type: 'piece-held' });
      if (index !== (next ?? 0) && index !== 0) {
        groups.delete(id);
        return Response.json({ class: 'unavailable' }, { status: 503 });
      }
      groups.set(id, index + 1);
      const last = index + 1 === total;
      if (last) groups.delete(id);
      if (step === 'lost') throw new TypeError('Failed to fetch');
      return Response.json({
        type: last ? 'checkpoint-persisted' : 'piece-held',
      });
    });
    return () => fetchDrafts.mockImplementation(persisted);
  }

  // Finding 2: the room took none of a group it did not finish, so every
  // row stays. Round 2, findings 1 and 4: the group keeps its name, and the
  // next try goes on from the piece with no answer, as the room holds the
  // ones before. Round 3, finding 3: a refusal drops the group in the room,
  // so the resumed piece is `unavailable`, and the send starts over from
  // the first piece at once. Fails if a resumed send waits for the next
  // page load once its group is gone.
  it('starts a resumed group over at once when the room dropped it, under the same name', async () => {
    const big = 'u_fast:material:mat_big';
    const text = await bigGroup(big);
    const rows = await readDrafts(big);
    const restore = draftRoom({ 1: 'too_fast' });
    try {
      await sweepDrafts('u_fast', tokens(ROOM));
      // The send stops at the refused piece; the rows stay as they were.
      expect(requests).toHaveLength(2);
      // Not toEqual, which takes 20 s in CI over the row's 5 MiB.
      expect(isDeepStrictEqual(await readDrafts(big), rows)).toBe(true);
      expect(await rowsText(big)).toBe(text);
      const [id, , count] =
        requests[0].headers.get('x-capy-group')?.split(',') ?? [];
      requests.length = 0;
      await sweepDrafts('u_fast', tokens(ROOM), { cleanup: false });
      const all = Array.from(
        { length: Number(count) },
        (_, index) => `${id},${index},${count}`
      );
      expect(
        requests.map(({ headers }) => headers.get('x-capy-group'))
      ).toEqual([`${id},1,${count}`, ...all]);
      expect(await readDrafts(big)).toEqual([]);
    } finally {
      restore();
    }
  }, 30_000);

  // Round 2, finding 4: a piece the room took whose answer was lost goes
  // again at the next try, held, and the send goes on from there.
  it('goes on from the piece whose answer was lost at the next trigger', async () => {
    const big = 'u_lost:material:mat_big';
    await bigGroup(big);
    const restore = draftRoom({ 1: 'lost' });
    try {
      await sweepDrafts('u_lost', tokens(ROOM));
      expect(requests).toHaveLength(2);
      const [id, , count] =
        requests[0].headers.get('x-capy-group')?.split(',') ?? [];
      requests.length = 0;
      await sweepDrafts('u_lost', tokens(ROOM), { cleanup: false });
      expect(
        requests.map(({ headers }) => headers.get('x-capy-group'))
      ).toEqual(
        Array.from(
          { length: Number(count) - 1 },
          (_, index) => `${id},${index + 1},${count}`
        )
      );
      expect(await readDrafts(big)).toEqual([]);
    } finally {
      restore();
    }
  }, 30_000);

  // Review 2026-12-28: a group whose small pieces stopped goes on in small
  // pieces. Fails if the next try sends it whole again.
  it('goes on in smaller pieces after a send of them stopped', async () => {
    const key = 'u_small_lost:material:mat_1';
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'z'.repeat(1.5 * 1024 * 1024));
    await putDrafts([
      draft('small-lost', { data: Y.encodeStateAsUpdate(doc), key }),
    ]);
    requests.length = 0;
    const restore = draftRoom({ 0: 'lost' });
    try {
      answer(413, 'split');
      await sweepDrafts('u_small_lost', tokens(ROOM));
      expect(requests).toHaveLength(2);
      requests.length = 0;
      await sweepDrafts('u_small_lost', tokens(ROOM), { cleanup: false });
      expect(
        requests.map(({ headers }) =>
          headers.get('x-capy-group')?.split(',').slice(1)
        )
      ).toEqual([
        ['0', '2'],
        ['1', '2'],
      ]);
      expect(await readDrafts(key)).toEqual([]);
    } finally {
      restore();
    }
  });

  // Round 2, finding 1: two sends of the same rows (a sweep, then an
  // opening editor or another tab) name one group, so the room holds one
  // copy, not two.
  it('names a group by its rows, the same at every send', async () => {
    const big = 'u_name:material:mat_big';
    await bigGroup(big);
    answer(503, 'unavailable');
    await sweepDrafts('u_name', tokens(ROOM));
    const first = requests[0].headers.get('x-capy-group');
    expect(first).toMatch(FIRST_PIECE);
    requests.length = 0;
    const { sweepDrafts: again } = await nextPageLoad();
    await again('u_name', tokens(ROOM));
    expect(requests[0].headers.get('x-capy-group')).toBe(first);
  }, 30_000);

  it('marks every row of a group whose later piece is refused, as the room took none of it', async () => {
    const big = 'u_partial:material:mat_big';
    const text = await bigGroup(big);
    storeNext();
    answer(422, 'limit');
    await sweepDrafts('u_partial', tokens(ROOM));
    expect(requests).toHaveLength(2);
    const left = await readDrafts(big);
    expect(left.map((row) => row.refused ?? false)).toEqual([true]);
    expect(await rowsText(big)).toBe(text);
  });

  // Rate-limit review r3 S8: a piece over the service's cap (a struct that
  // cannot be cut) is never sent, so it neither times the user out nor
  // retries; the editor gets it.
  it('leaves a piece over the service cap to the editor without sending it', async () => {
    const key = 'u_over:material:mat_over';
    const doc = new Y.Doc();
    let update: Uint8Array = new Uint8Array();
    doc.once('update', (bytes: Uint8Array) => {
      update = bytes;
    });
    doc.getMap('m').set('blob', new Uint8Array(9 * 1024 * 1024));
    await putDrafts([
      draft(`over-${crypto.randomUUID()}`, { data: update, key }),
    ]);
    requests.length = 0;
    await sweepDrafts('u_over', tokens(ROOM));
    expect(requests).toHaveLength(0);
    expect((await readDrafts(key)).every((row) => row.held)).toBe(true);
  });

  it("sends a quiz's keys with the keys token, and a file's rows one request per base", async () => {
    const quiz = 'u_items:material:q_1:keys';
    const keysRoom = 'keys:q_1:schema:1';
    await leftRows(quiz, keysRoom);
    const file = 'u_items:file:f_1';
    const fileRoom = 'source:f_1:epoch:2';
    await leftRows(file, `${fileRoom}@sha_a`, 'sha_a');
    await leftRows(file, `${fileRoom}@sha_b`, 'sha_b');
    const asked: unknown[] = [];
    const api = {
      post: vi.fn(async (path: string, body: unknown) => {
        asked.push([path, body]);
        return {
          access: 'write',
          room: path.startsWith('/files/')
            ? fileRoom
            : (body as { document?: string }).document === 'keys'
              ? keysRoom
              : 'material:q_1:schema:1',
          token: 'room-token',
          url: 'ws://collab.test',
        };
      }),
    };
    requests.length = 0;
    await sweepDrafts('u_items', api);
    // The quiz settles its keys' fate first, then the keys token sends them.
    expect(asked).toEqual([
      ['/files/f_1/collaboration-token', {}],
      ['/materials/q_1/collaboration-token', {}],
      ['/materials/q_1/collaboration-token', { document: 'keys' }],
    ]);
    expect(requests.map((sent) => sent.headers.get('x-capy-room'))).toEqual([
      fileRoom,
      fileRoom,
      keysRoom,
    ]);
    expect(
      requests
        .slice(0, 2)
        .map((sent) => sent.headers.get('x-capy-base'))
        .sort()
    ).toEqual(['sha_a', 'sha_b']);
    expect(await readDrafts(quiz)).toEqual([]);
    expect(await readDrafts(file)).toEqual([]);
  });

  it('still reports a group it left for the editor when the group enters recovery', async () => {
    const key = 'u_held:file:f_1';
    const lineage = 'source:f_1:epoch:1@sha_a';
    await leftRows(key, lineage, 'sha_a');
    requests.length = 0;
    answer(409, 'lineage');
    await sweepDrafts('u_held', tokens('source:f_1:epoch:1'));
    expect((await readDrafts(key)).every((row) => row.held)).toBe(true);
    // The file moved on: the next open shows the group as another epoch's
    // draft, and it is reported (human/frontend/office-files.md 2026-10-05).
    const group = (
      await draftGroups(
        await readDrafts(key),
        'source:f_1:epoch:2@sha_b',
        sameSourceLineage('docx')
      )
    ).recovery;
    expect(group).toHaveLength(2);
    const report = vi.fn();
    reportRecoveryGroup(group, report, false);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      'other_epoch_draft',
      'reopen',
      draftBytes(group)
    );
  });

  it('sends rows a kept epoch left reported once they are current again', async () => {
    const key = 'u_kept:material:mat_1';
    const rows = await leftRows(key);
    await markDraftsReported(
      key,
      rows.map((row) => row.id)
    );
    requests.length = 0;
    await sweepDrafts('u_kept', tokens(ROOM));
    expect(requests).toHaveLength(1);
    expect(await readDrafts(key)).toEqual([]);
  });

  it('deletes the drafts of a document the account lost in the load sweep alone', async () => {
    const key = 'u_lost:material:mat_1';
    await leftRows(key);
    const api = {
      post: vi.fn(async () => {
        throw new ApiError(404, 'Not Found');
      }),
    };
    await sweepDrafts('u_lost', api, { cleanup: false });
    expect(await readDrafts(key)).toHaveLength(2);
    // Settled for this page load's later triggers: no token asked again.
    await sweepDrafts('u_lost', api, { cleanup: false });
    expect(api.post).toHaveBeenCalledTimes(1);
    // The load sweep reads every document, settled or not.
    await sweepDrafts('u_lost', api, { cleanup: true });
    expect(await readDrafts(key)).toEqual([]);
  });

  it('stops when the page signs in as someone else', async () => {
    const key = 'u_switch:material:mat_1';
    await leftRows(key);
    let signedIn = true;
    const api = {
      post: vi.fn(async () => {
        signedIn = false;
        return {
          access: 'write',
          room: ROOM,
          token: 'room-token',
          url: 'wss://collab.test',
        };
      }),
    };
    requests.length = 0;
    await sweepDrafts('u_switch', api, { current: () => signedIn });
    expect(requests).toHaveLength(0);
    expect(await readDrafts(key)).toHaveLength(2);
  });

  it("splits an opening editor's rows: accepted ones apply, never-accepted ones with a token send, held or tokenless ones open copy-only when they draw, else apply (Q326, Q360)", async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'base');
    const whole = Y.encodeStateAsUpdate(doc);
    const before = Y.encodeStateVector(doc);
    doc.getText('content').insert(4, ' typed');
    const typed = Y.encodeStateAsUpdate(doc, before);
    // The drafts worker decides what draws, from the stored rows (r5 N5).
    const key = 'u_split:material:mat_1';
    const accepted = draft('a:1', { accepted: true, held: true, key });
    const sent = draft('b:1', { grants: [grant(7)], key });
    const held = draft('c:1', {
      data: whole,
      grants: [grant(8)],
      held: true,
      key,
    });
    const bare = draft('d:1', { data: whole, key, kind: 'state' });
    const needsBase = draft('e:1', { data: typed, held: true, key });
    await putDrafts([accepted, sent, held, bare, needsBase]);
    const drawn = await draftGroups([accepted, sent, held, bare], ROOM);
    expect(drawn.recovery).toEqual([held, bare]);
    expect(drawn.refused).toBe(true);
    expect(splitOpenDrafts(drawn.current)).toEqual({
      apply: [accepted],
      send: [sent],
    });
    // Steps that need the room's document: the editor applies them.
    const applied = await draftGroups([accepted, sent, needsBase], ROOM);
    expect(applied.recovery).toEqual([]);
    expect(splitOpenDrafts(applied.current)).toEqual({
      apply: [accepted, needsBase],
      send: [sent],
    });
    // The worker decides from what is stored: rows it cannot read stay
    // current, never drawn on the main thread.
    const unstored = draft('f:1', { data: whole, key, kind: 'state' });
    expect((await draftGroups([unstored], ROOM)).current).toEqual([unstored]);
  });

  it("keeps a never-accepted session's late rows for the editor's merge, never copy-only nor sent", async () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'late');
    const key = 'u_split_late:material:mat_1';
    const tokenless = draft('a:1', {
      data: Y.encodeStateAsUpdate(doc),
      key,
      kind: 'state',
      late: true,
    });
    const granted = draft('b:1', { grants: [grant(9)], key, late: true });
    await putDrafts([tokenless, granted]);
    const opened = await draftGroups([tokenless, granted], ROOM);
    expect(opened.recovery).toEqual([]);
    expect(splitOpenDrafts(opened.current)).toEqual({
      apply: [tokenless, granted],
      send: [],
    });
  });

  it("sends a closed offline tab's never-accepted rows with its stored token under the tab's id, until stored or held (Q319, Q326)", async () => {
    const editor = {
      access: 'write' as const,
      room: ROOM,
      token: 'editor-token',
      url: 'wss://collab.test',
    };
    for (const [key, refusal] of [
      ['u_open:material:mat_1', null],
      ['u_open:material:mat_2', 'unassigned'],
    ] as const) {
      // The tab typed offline only, then closed.
      const tab = grant(41, key);
      const { client, recorder } = noteRecorder(key, 'base ', {
        token: () => tab,
      });
      recorder.disconnected();
      client.getText('content').insert(5, 'offline');
      await recorder.dispose();
      // An accepted session's row is the editor's to apply: never sent.
      await putDrafts([draft(`accepted-${key}`, { accepted: true, key })]);
      requests.length = 0;
      if (refusal) answer(409, refusal);
      else storeNext();
      const sender = draftSender(key, async () => editor);
      await sender.settled;
      expect(sender.kept).toBe(!!refusal);
      expect(requests).toHaveLength(1);
      const [sent] = requests;
      expect(sent.headers.get('authorization')).toBe('Bearer editor-token');
      expect(sent.headers.get('x-capy-grants')).toBe(tab);
      // The edits go as the tab wrote them, under its own client id.
      expect(
        Y.decodeUpdate(sent.body).structs.some(
          (struct) => struct.id.client === client.clientID
        )
      ).toBe(true);
      const left = (await readDrafts(key)).filter((row) => !row.accepted);
      if (refusal) {
        // Still refused under that id: held, so the next open shows it
        // copy-only (Q360).
        expect(left.length).toBeGreaterThan(0);
        expect(left.every((row) => row.held)).toBe(true);
        expect((await draftGroups(left, ROOM)).recovery).toEqual(left);
      } else expect(left).toEqual([]);
    }
  });

  const roomToken = async () => ({
    access: 'write' as const,
    room: ROOM,
    token: 'room-token',
    url: 'wss://collab.test',
  });

  // Epo 2026-11-23: an opening editor's send answered busy goes again 10 s
  // later, not after the 30 s backoff.
  it("sends an opening editor's group answered busy again 10 s later", async () => {
    const key = 'u_busy_send:material:mat_1';
    await putDrafts(
      (await leftRows(key)).map((row) => ({ ...row, grants: [grant(9)] }))
    );
    requests.length = 0;
    const { held, restore } = heldBusyRetries();
    answer(409, 'busy');
    const sender = draftSender(key, roomToken);
    try {
      await vi.waitFor(() => expect(held).toHaveLength(1));
      expect(sender.done).toBe(false);
      storeNext();
      held[0]();
      await sender.settled;
      expect(requests).toHaveLength(2);
      expect(await readDrafts(key)).toEqual([]);
    } finally {
      restore();
      sender.stop();
    }
  });

  // Q420 (review r4 M2): a recording session holds its own lock, so another
  // tab's late merge leaves its rows alone; the lock goes as recording stops.
  it("holds a recording session's lock until it stops recording", async () => {
    const { recorder } = noteRecorder('u_1:material:session-lock', 'a');
    await vi.waitFor(async () =>
      expect((await heldDraftSessions()).has(recorder.session)).toBe(true)
    );
    recorder.late();
    await vi.waitFor(async () =>
      expect((await heldDraftSessions()).has(recorder.session)).toBe(false)
    );
  });

  // Review r4 N5: a late group settles the send at once, though another
  // group waits for a retry: the editor's late merge takes every row.
  it('settles at once when a group is answered late, though another waits for a retry', async () => {
    const key = 'u_late_mixed:material:mat_1';
    const rows = [
      ...(await leftRows(key)),
      ...(await leftRows(key, `${ROOM}@b`)),
    ];
    await putDrafts(rows.map((row) => ({ ...row, grants: [grant(12)] })));
    requests.length = 0;
    answer(409, 'late');
    answer(503);
    const sender = draftSender(key, roomToken);
    try {
      await vi.waitFor(() => expect(sender.done).toBe(true));
      expect(sender.late).toBe(true);
      expect(requests).toHaveLength(2);
    } finally {
      sender.stop();
    }
  });

  // Q406 (review r3 M2): a group the room answers late is marked late and
  // the send says so, so the editor takes the late path in this session.
  it('settles a send answered late, its rows marked late and the sender saying so', async () => {
    const key = 'u_late_send:material:mat_1';
    await putDrafts(
      (await leftRows(key)).map((row) => ({ ...row, grants: [grant(12)] }))
    );
    requests.length = 0;
    answer(409, 'late');
    const sender = draftSender(key, roomToken);
    await sender.settled;
    expect(sender.late).toBe(true);
    expect(sender.kept).toBe(false);
    const rows = await readDrafts(key);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.late)).toBe(true);
  });

  // Q328: a send whose answer was lost goes again, at once when the browser
  // is back online; the room takes the old steps again as a no-op (Q321).
  it('sends again after a lost answer, at once when the browser came back online during the try, and settles on the next answer (Q360)', async () => {
    const key = 'u_lost:material:mat_1';
    await putDrafts(
      (await leftRows(key)).map((row) => ({ ...row, grants: [grant(9)] }))
    );
    requests.length = 0;
    const calls = fetchDrafts.mock.calls.length;
    let lose = () => {};
    fetchDrafts.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          lose = () => reject(new TypeError('Failed to fetch'));
        })
    );
    // The page's online event (this vitest has no window).
    const page = new EventTarget();
    Object.assign(globalThis, {
      addEventListener: page.addEventListener.bind(page),
      removeEventListener: page.removeEventListener.bind(page),
    });
    const sender = draftSender(key, roomToken);
    await vi.waitFor(() =>
      expect(fetchDrafts).toHaveBeenCalledTimes(calls + 1)
    );
    // Online while the lost try is out: the next goes as it ends.
    page.dispatchEvent(new Event('online'));
    storeNext();
    lose();
    await sender.settled;
    Reflect.deleteProperty(globalThis, 'addEventListener');
    Reflect.deleteProperty(globalThis, 'removeEventListener');
    expect(requests).toHaveLength(1);
    expect(await readDrafts(key)).toEqual([]);
  });

  it('sends at once when asked during its backoff, a reconnect while steps are held (Q360)', async () => {
    const key = 'u_now:material:mat_1';
    await putDrafts(
      (await leftRows(key)).map((row) => ({ ...row, grants: [grant(9)] }))
    );
    requests.length = 0;
    const calls = fetchDrafts.mock.calls.length;
    fetchDrafts.mockImplementationOnce(async () => {
      throw new TypeError('Failed to fetch');
    });
    const sender = draftSender(key, roomToken);
    await vi.waitFor(() =>
      expect(fetchDrafts).toHaveBeenCalledTimes(calls + 1)
    );
    storeNext();
    sender.now();
    await sender.settled;
    expect(requests).toHaveLength(1);
  });

  it("presents the group's stored room tokens, newest first, one per client id (Q288, Q322)", async () => {
    const key = 'u_grants:material:mat_1';
    const [state, update] = await leftRows(key);
    const [older, a, newer, b] = [
      grant(1, 'old'),
      grant(2),
      grant(1),
      grant(3),
    ];
    await putDrafts([
      { ...state, grants: [older, a], savedAt: Date.now() - 2 },
      { ...update, grants: [newer, b], savedAt: Date.now() - 1 },
    ]);
    requests.length = 0;
    storeNext();
    await sweepDrafts('u_grants', tokens(ROOM));
    expect(requests).toHaveLength(1);
    // One session's refreshed tokens take one slot: its newest.
    expect(requests[0].headers.get('x-capy-grants')).toBe(
      [b, newer, a].join(',')
    );
  });

  it("names the stored version the group's oldest row was made at, a row from before versions or before the first stored version as 1 (in-place collection, review r1 L8)", async () => {
    for (const [key, versions, sent] of [
      ['u_ver:material:mat_1', [9, 6], '6'],
      ['u_ver:material:mat_2', [9, undefined], '1'],
      ['u_ver:material:mat_3', [9, 0], '1'],
    ] as const) {
      const [state, update] = await leftRows(key);
      await putDrafts([
        { ...state, version: versions[0] },
        { ...update, version: versions[1] },
      ]);
      requests.length = 0;
      storeNext();
      await sweepDrafts('u_ver', tokens(ROOM));
      expect(requests[0].headers.get('x-capy-version')).toBe(sent);
    }
  });

  it('sends the client protocol, and stops for the page load once refused as outdated, marking no row', async () => {
    const page = await nextPageLoad();
    const { takeUpdateLoad } = await import('./appRelease');
    const first = 'u_stale:material:mat_1';
    const second = 'u_stale:material:mat_2';
    await leftRows(first);
    await leftRows(second);
    requests.length = 0;
    answer(426, 'outdated');
    await page.sweepDrafts('u_stale', tokens(ROOM));
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.get('x-capy-protocol')).toBe(
      String(CLIENT_PROTOCOL)
    );
    // Kept as they were, for the reloaded page to send.
    for (const key of [first, second]) {
      const rows = await readDrafts(key);
      expect(rows).toHaveLength(2);
      expect(rows.some((row) => row.held || row.refused)).toBe(false);
    }
    // No later trigger of this page load sends anything.
    await page.sweepDrafts('u_stale', tokens(ROOM), { cleanup: false });
    expect(requests).toHaveLength(1);
    // The next page change loads the new app.
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: { getItem: () => null, setItem: () => undefined },
    });
    expect(takeUpdateLoad()).toBe(true);
    Reflect.deleteProperty(globalThis, 'sessionStorage');
    // The reloaded page (the new build) sends them through its checks.
    const reloaded = await nextPageLoad();
    await reloaded.sweepDrafts('u_stale', tokens(ROOM));
    expect(requests).toHaveLength(3);
    expect(await readDrafts(first)).toEqual([]);
    expect(await readDrafts(second)).toEqual([]);
  });

  it('runs one sweep at a time, whichever trigger starts it', async () => {
    const first = 'u_once:material:mat_1';
    const second = 'u_once:material:mat_2';
    await leftRows(first);
    await leftRows(second);
    requests.length = 0;
    const release = held();
    const api = tokens(ROOM);
    const sweep = sweepDrafts('u_once', api);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    // Coming back online while the first sweep sends its first document:
    // nothing runs, not even for the document it has not reached.
    await sweepDrafts('u_once', api);
    expect(api.post).toHaveBeenCalledTimes(1);
    release();
    await sweep;
    expect(requests).toHaveLength(2);
    expect(await readDrafts(first)).toEqual([]);
    expect(await readDrafts(second)).toEqual([]);
  });
});
